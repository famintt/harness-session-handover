# Codex App Server adapter

`adapter.mjs` exports `runSession(options)`. It starts a **new Codex thread** through the local `codex app-server --listen stdio://` JSONL interface and starts one turn with the supplied handoff prompt. It never resumes/forks the source session, writes Codex configuration, changes credentials, or starts a real model in the test suite.

## Requirements

Use Node.js 22.19+ (or 24+) and an already installed/authenticated Codex CLI whose App Server implements the [official stdio protocol](https://developers.openai.com/codex/app-server). The adapter does not install Codex, set up Windows sandboxing, or perform login. `provider` maps to `thread/start.modelProvider`; `effort` maps to `turn/start.effort`. For a version-specific schema, the official docs provide `codex app-server generate-json-schema`; the protocol tests below cover the documented contract rather than compatibility with every CLI release.

## Finding the CLI

`executable` is optional. When it is omitted the adapter resolves, in order:

1. `SESSION_HANDOFF_CODEX_EXE` (an absolute path, useful for portable installs);
2. `codex` on `PATH` (`codex.exe`/`codex.cmd`/`codex.bat` on Windows);
3. the CLI bundled with the **Codex desktop app** on Windows, i.e.
   `<Program Files>\WindowsApps\OpenAI.Codex_<version>_<arch>__<hash>\app\resources\codex.exe`,
   choosing the highest installed package version.

A previously inspected Windows desktop bundle shipped `codex-cli 0.174.0-alpha.17`, which supported `codex app-server --listen stdio://`. Because the MSIX folder name contains the app version, discovery re-scans on each run instead of caching a path. If the desktop app is not installed and `codex` is not on `PATH`, the spawn fails with `spawn_error`; pass `--executable` or install the CLI.

The bundled CLI reads the same `~/.codex/config.toml` as the desktop app, so a configured `model`, `model_reasoning_effort`, and `model_providers.*` are inherited when `route` omits them. This is how a custom provider configured for the desktop app keeps working without any adapter-specific configuration.

## API

```js
import { runSession } from './adapter.mjs'

const result = await runSession({
  cwd: process.cwd(),
  prompt: 'Continue from the handoff summary below…',
  sourceSessionId: 'optional-source-session-id',
  route: {
    model: 'YOUR_CONFIGURED_MODEL',
    provider: 'openai',
    effort: 'medium',
    approvalPolicy: 'never',
    sandbox: 'read-only',
  },
  budget: { maxMessages: 12 },
  executable: 'codex',
  signal: abortController.signal,
  onEvent(event) { /* synchronous: persist session before turn/start */ },
})
```

Only `cwd` and `prompt` are required. `sourceSessionId`, when supplied, identifies the source for validation; it is never passed as a Codex thread id. `sessionId` remains a legacy alias for that source field. The adapter returns the fresh `thread.id` as its session identifier, or `thread.sessionId` if the server explicitly supplies it, and rejects a response that reuses the supplied source id. The optional `onEvent` callback receives `{kind:'session', sessionId, threadId, route}` after the fresh thread is acknowledged and **before** `turn/start`. A synchronous persistence exception aborts the run and closes the owned process. Other event kinds are `message`, `tool`, `approval-denied`, and `warning`. Callback promises are rejected as unsupported.

The returned object is `{sessionId, outcome, reason?, messages, counters, route, error?}`. `outcome` is `complete`, `handoff`, `error`, or `cancelled`. Messages contain `{role, content}` entries for the supplied user prompt, completed assistant messages, and completed tool items. `route` records requested settings and any values the App Server actually returns. Codex does not expose an exact upstream model-request count in these events, so `counters.modelRequests` is always `null`; completed assistant messages and unique observed tool items have separate local counts.

An optional `title` (1–200 characters on one line) names the newly created thread with `thread/name/set` before `turn/start`. The resulting `titleStatus` is `applied` after success, or `unsupported` if an old server explicitly lacks the method or reports that the fresh thread has no rollout to name yet. Other RPC failures stop before model work; the observed thread identity remains available for recovery. The method and `{threadId, name}` parameters were verified in the non-experimental JSON Schema and an isolated no-model protocol probe of `codex-cli 0.174.0-alpha.17`. No naming request is sent when `title` is omitted.

## Safety and bounds

- The default approval policy is `never`; the default sandbox is `read-only`. Defaults are returned in `route`. An explicit `workspace-write` sandbox is limited to `cwd` with network disabled; other supplied sandbox values are forwarded as requested. The adapter never broadens a route silently.
- This adapter has no interactive approval UI. It declines command/file approvals, grants no requested sandbox permissions, and declines MCP elicitation. A run that needs one returns an error; an approval response is never reported as successful work.
- `budget.maxMessages` is optional and disabled by default (`0`). When positive, it counts distinct, completed `agentMessage` items, not requests, retries, tokens, or tool calls. Reaching the count interrupts the active turn and waits for its matching `turn/completed` plus child cleanup before returning `handoff` with reason `max_messages`.
- Only an explicit `session_turn_limit_exceeded` in a structured App Server error becomes `handoff`. Account usage limits, rate limits, authentication errors, context-window errors, and matching words in assistant text or stderr remain errors or normal output.
- The adapter uses `shell:false`, drains stderr without storing it, and enforces JSONL line, total output, transcript, item, event, RPC, total-session, interrupt, and shutdown bounds. On Windows it requires a native executable path/name; `.cmd`, `.bat`, and PowerShell shims are refused rather than run through a shell. Process-tree termination uses `taskkill.exe /T /F` for the owned child only.
- This module does not write the durable summary/state or rotate Codex sessions. The shared handoff controller owns those operations. Keep `onEvent` synchronous so it can durably record the session id before work starts.

`createCodexAdapter({spawn, platform, terminate, limits})` is the injection seam for tests/embedding and returns `{runSession}`. All dependencies are optional. `terminate(child, signal)` must return only after its own termination request is bounded; production defaults terminate the owned process tree. `limits` can override the exported positive integer `DEFAULT_LIMITS`: RPC 30s, total run 60min, interrupt completion 15s, graceful shutdown 3s, each kill wait 3s, JSONL record 8MiB, all stdout/stderr 64MiB, transcript 8MiB, 20,000 known items, and 200,000 protocol messages. Limits are local safety bounds and never provider billing counters.

## Extension guidance

For a packaged Codex installation, use the native plugin skill as the user-facing entry point (`$handoff` or `/skills` in the official CLI). Codex lifecycle hooks can observe lifecycle points, but they do not themselves switch the active interactive terminal to a new thread. Call this adapter from an explicit session controller that owns the App Server process.

## Verification

`node --test tests/codex-adapter.test.mjs tests/codex-discovery.test.mjs` uses an injected in-memory child process. It covers protocol ordering, route handling, event counting, approvals, budget interruption, exhaustion classification, abort/deadline/cleanup behavior, and malformed or oversized output. It does not call `codex`, contact a provider, or establish a Codex account's quota/reset behavior. `tests/codex-discovery.test.mjs` covers executable resolution (env override, PATH precedence, highest desktop package version, unreadable `WindowsApps`) with an injected filesystem.

Run these commands from platforms/codex in the source checkout. Release ZIPs omit tests. Version 1.4.0 does not claim a live authenticated model or desktop continuation test.
