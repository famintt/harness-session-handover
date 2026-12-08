# Native Codex desktop handoff

Use the currently available native tool schemas as authoritative. Discover tools by their names/descriptions; this plugin provides the workflow and durable local records, while Codex provides chat creation and navigation.

## Save a new snapshot

Given `<plugin-root>/skills/handoff/SKILL.md`, resolve the plugin root as `resolve(dirname(skillFile), '..', '..')`. Use its absolute `bin/desktop-handoff.mjs` path and pass arguments safely for the active shell:

```text
node <plugin-root>/bin/desktop-handoff.mjs prepare --summary-file <absolute-summary-file> --cwd <absolute-original-workspace>
```

The helper needs Node but no separate Codex CLI. It returns a unique `id`, `token`, `summaryPath`, `promptPath`, `recordPath`, `prompt`, `title`, and `phase: prepared`; `title` equals `token`. The legacy optional `--title` is retained as `sourceTitle` context, not as the new chat title. Its durable state defaults to `~/.session-handoff/desktop`; `--state-dir` can choose a different directory and must then be passed on every command. Keep a small `receipt.json` in the snapshot's workspace directory recording `id`, `recordPath`, `summaryPath`, `promptPath`, and `stateDir` (the parent directory of `recordPath`) so it can be recovered in the relevant workspace later.

The source session is optional. Use a verified `CODEX_THREAD_ID`, native chat metadata, or SessionStart hook if available; otherwise omit `--source-session`. Never guess an ID, and do not block a desktop handoff because it is unknown. Each new prepare is a new snapshot, including a second save from the same source chat. Reuse the same record when retrying delivery of that snapshot.

For save-only requests, stop here and link the saved summary. For continuation, complete the following steps yourself without asking the user to run a command. If Node is unavailable, save the summary, initial prompt, and the same receipt states directly with file tools, and use native chat tools; a missing Node runtime alone need not block native creation.

## Create and open the new chat

1. Resolve the destination before claiming the record. Call `list_projects`; select the current saved project only when its identity or workspace matches and its execution host matches the source when host metadata is available. Matching paths on different hosts do not identify the same workspace. Use `target: {type: "project", projectId: <returned-id>, environment: {type: "local"}}`; here `local` means the saved project's configured host. For a local chat without a matching project use `target: {type: "projectless"}`. If a remote source has no matching saved project, save the handoff and explain that a matching destination is needed rather than moving the task to a local host. Do not guess a project ID or request a worktree unless the user asked for one.
2. Projectless creation may use a new directory. The saved `prompt` embeds the original absolute workspace and full summary, and directs the new chat to continue work there. Do not claim the new chat's default directory is identical. Preserve the original working files; if access to them is denied, the new chat must report the real access requirement rather than recreate them elsewhere.
3. Immediately before the creation call, run `claim --record <id>`. It returns `{launchAllowed, record}`. Only `launchAllowed: true` authorizes this delivery attempt. `false` means inspect the existing record and destination; never create again on that attempt. Record `launching` before invoking the native tool even when managing receipts manually.
4. Call `create_thread` once with `prompt: record.prompt`, `title: record.token`, and the resolved target. The title must be exactly the unique token, such as `handoff-0123456789ab`, with no prefix, suffix, or source title. The prompt's first line is the same token, so it also remains available when reconciling a lost response. Omit `model` and `thinking` by default; set them only when the user expressly requested those settings and the native schema supports them. Do not copy old CLI route fields into this call. Do not use `fork_thread`, which retains the old chat history.
5. On success with a real `threadId`, immediately run `delivered --record <id> --thread-id <threadId>` and optionally `--host-id <hostId>` from the response. Record the same destination in the workspace receipt. A returned `clientThreadId` alone means queued setup: run `queued --record <id> --client-thread-id <clientThreadId>`. Never pass it to a tool expecting a real `threadId`.
6. With a verified real `threadId`, call `navigate_to_codex_page` to open it. A navigation failure does not undo successful creation; report the created chat and do not create another. Use `read_thread` or `wait_threads` with the returned ID/host if a launch check is needed; the new chat's initial prompt already requests continuation, so no extra message is necessary. Do not wait for the underlying task to finish before completing the handoff.
7. Report the saved summary and created/opened chat briefly. Include the native creation marker required by `create_thread`: `::created-thread{threadId="..."}` on its own line, or `::created-thread{clientThreadId="..."}` for queued setup. Describe a queued result as queued, not opened or running. If a queued result later yields a verified real ID, record it and navigate then.

## Recover without duplicate chats

Inspect `status --record <id>` first. A delivered record already has `targetThreadId`: open that chat rather than creating a second one. Opening it does not mean sending a new instruction; send a follow-up only when the human explicitly requested continuing or messaging that existing chat, and only if it needs a new instruction.

If creation throws, times out, or returns an ambiguous response, run `uncertain --record <id> --error <brief-error>`. Preserve any returned identifiers. Look for the unique token in native `list_threads` results and verify the candidate's initial prompt with `read_thread` before recording `delivered`. Only inspect relevant candidates. Do not assume a nearby timestamp or similar title proves identity. If no destination is verified, report the saved summary and unresolved creation outcome. Never start a second chat just because the first response was lost. A lingering lock also requires inspection, not automatic removal.

For queued setup without a real ID, keep the queued receipt and marker. Native listing/status may later reveal the actual chat; verify the token before using it. Do not guess a real ID from the client ID.

If native creation is unavailable, preserve the summary and ready-to-paste prompt and explain the missing desktop capability. Offer the CLI path only when useful, and use it only if requested. Saving is not proof that a chat was created.
