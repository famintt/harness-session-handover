# Claude Code session adapter

`adapter.mjs` exports `runSession(options)` for one fresh, non-interactive Claude Code CLI session. It has no DSH imports and uses only Node built-ins. The shared rotation controller and CLI call this adapter; this file does not create summaries, rotate sessions, change Claude configuration, or install plugins.

## Requirements and evidence

- Claude Code CLI available as `claude` on `PATH`, or pass an executable path.
- CLI options used here are documented in the [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference): `--session-id` (UUID), `--print`, `--output-format stream-json`, `--verbose`, `--input-format text`, `--model`, `--effort`, `--permission-mode`, and `--max-turns`.
- `--permission-prompts none` requires Claude Code v2.1.259 or later. It makes a headless permission request deny instead of waiting for an interactive prompt.
- The official [hooks reference](https://code.claude.com/docs/en/hooks) exposes `session_id`, `transcript_path`, `cwd`, and `permission_mode` to hook scripts. Hooks can observe session lifecycle and add context, but cannot create the next session; this adapter starts one process with a fresh session UUID.
- The [Agent SDK TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript) documents stream message `system.init`, `assistant`, and terminal `result` subtypes such as `success` and `error_max_turns`. Tests feed representative JSONL events to an injected fake child process. They do not launch Claude, use an authenticated account, or prove every CLI version emits identical stream shapes.

## Calling it

```js
import { runSession } from './adapter.mjs'

const result = await runSession({
  cwd: '/work/project',
  prompt: 'Continue from the handoff summary: ...',
  // Omit sessionId to generate a new UUID. A supplied UUID must also be unused.
  // sourceSessionId is comparison metadata only; it never selects a session to resume.
  sourceSessionId: 'previous-session-id',
  route: { model: 'sonnet', effort: 'high', permissionMode: 'plan' },
  budget: { maxTurns: 8 },
  onEvent(event) {
    if (event.kind === 'session') persistTargetId(event.sessionId)
  },
})
```

The adapter emits a `session` reservation event **before spawn and before writing the prompt to stdin**, allowing the caller to persist the target ID before any Claude work begins. It reserves an identity rather than claiming the native session already exists. A later `system.init` session event reports the effective model, effort, and permission mode. Other synchronous `onEvent` kinds are `message` (assistant text), `tool` (tool-use block), `error`, and `usage`. A callback exception aborts and cleans up the owned child; async callbacks are rejected.

`runSession` returns `{sessionId, outcome, reason?, messages, counters, route, error?}`. Outcomes are `complete`, `handoff`, `error`, or `cancelled`. `messages` contains the original user prompt and observed assistant text, plus observed tool-result text. The counters are:

- `modelRequests`: always `null`; CLI stream usage, turn counts, and assistant messages do not prove the exact number of underlying model requests or retries.
- `assistantMessages`: distinct assistant message IDs seen on the stream.
- `toolCalls`: distinct `tool_use` / `server_tool_use` blocks seen on the stream.

## Route, permission, and budget behavior

- Omitted `route.permissionMode` is explicitly set to `dontAsk`; `--permission-prompts none` prevents interactive permission prompts in headless mode. This may deny a tool that needs approval. Supplied documented modes are passed through, except `bypassPermissions`, which is rejected. The adapter never adds `--dangerously-skip-permissions`.
- Omitted model or effort remain Claude's configured defaults; the `system.init` event is returned as the effective route. Pass the original values in `route` when the caller needs to preserve them across a rotation. Unknown route fields are rejected instead of silently ignored.
- `budget.maxTurns` is Claude Code's native agent-turn limit, passed as `--max-turns`. It is not an API request or model-call limit. A `result` with exact subtype `error_max_turns`, or a structured failure containing the exact `session_turn_limit_exceeded` code, returns `outcome: 'handoff'`. Authentication, quota, billing, generic execution, and non-matching limit errors return `outcome: 'error'` and are never classified as a handoff.
- No turn budget is imposed when `budget.maxTurns` is omitted. An independent 30-minute process deadline still applies.

## Bounds, cleanup, and platform limits

Default caps: 1 MiB prompt; 32 MiB stdout or stderr; 2 MiB per JSONL record; 64 KiB retained stderr; 100,000 stream events; 10,000 messages; 30-minute runtime. On cancel, timeout, malformed output, a callback failure, or a bound violation, the adapter closes stdin, sends a graceful termination, escalates after 1.5 seconds, and waits up to 5 seconds for child cleanup. If it cannot confirm process exit, it returns an error with `cleanup_timeout`; the caller must not start another continuation while the child might still be working.

`spawn` always uses an argument array with `shell: false`; the prompt is stdin, never shell text or a command-line argument. On Windows, `.cmd`, `.bat`, and `.ps1` shims are rejected rather than launched through a shell. Use a native `claude.exe` or run the adapter inside WSL with the Linux Claude binary.

## Tests

Run only the adapter tests with:

```sh
node --test tests/claude-adapter.test.mjs
```

All child processes in these tests are in-memory fakes. No real Claude CLI process or model request is started.

Run from platforms/codex in the source checkout; Release ZIPs omit tests. This optional headless adapter is bundled with the unified CLI. For the native Claude Code plugin and recovery panel, install the separate Claude Code release.
