# Controlled CLI continuation

Use this route in Codex CLI / Claude Code or when the user explicitly wants a controlled CLI process. It does not open or switch the visible Codex desktop chat. Native desktop continuation uses `desktop.md` instead.

For official Codex CLI, the user invokes this skill as `$handoff` or selects `handoff` through `/skills`. Do not suggest a bare `/handoff` command or install a wrapper as part of a handoff.

1. Determine the platform and source session ID from the `[session-handoff]` SessionStart context or another verified native source. The hook supplies the absolute CLI path. Otherwise locate `bin/handoff.mjs` from the plugin root (two directories above `skills/handoff/SKILL.md`). Never invent the source ID. If it is missing, save the summary and explain the missing ID; standalone `run` remains available for a new task.
2. Save a UTF-8 summary using the shared requirements in `SKILL.md`, at most 20,000 characters.
3. Prepare a durable CLI record:

   `node <plugin-root>/bin/handoff.mjs prepare --platform codex|claude-code --source-session <verified-id> --summary-file <summary-path> --cwd <absolute-workspace>`

   Pass arguments safely for the active shell. A hook's JSON argument vector is data, not shell-escaped source. Preserve original model and effort where known. Codex also accepts provider, approval policy and sandbox; Claude accepts permission mode. Do not guess unknown values. Read the returned `id`, `summaryPath`, `phase`, `cwd`, `route`, and `budget`.

   CLI records remain immutable, one per platform/source session. If a record already exists, inspect it: repeated `prepare` returns the first saved snapshot, not updated contents. Do not present that old snapshot as a newly saved one or invent a source ID to bypass this invariant. Desktop snapshots do not have this limitation.
4. For a requested continuation, run `node <plugin-root>/bin/handoff.mjs start --record <id>`. For save-only requests, report the saved record without starting. This launches a separate controlled CLI process and keeps the original session intact.
5. Add `--auto --max-handoffs N` only when the user requested automatic continuation; use a cap (default three). `--max-messages N` means completed Codex assistant messages; `--max-turns N` means native Claude turns. Neither means provider model-request attempts. Route and budget are fixed after preparation.
6. Inspect final JSON. `complete` means that controlled run finished. `handoff-ready` names a prepared next record. `error` requires diagnosis, never blind rotation for quota, auth, or rate limits. `cancelled` means the child was stopped. `launching` / `uncertain` may already have a target: inspect it and its lock before recovery, never duplicate it.

Codex continuations use the same `handoff-ID` as their prompt first line and requested thread title. `titleStatus: applied` confirms the App Server accepted the name. `titleStatus: unsupported` means the old server explicitly lacks naming support for the fresh thread; the continuation can still run and its display name is host-generated. Do not report an explicitly applied title in that case.

For a new controlled task, use `run --platform ... --prompt-file <utf8-file>` with route options and optional budget. No budget or auto-rotation is enabled by default. State is under `~/.session-handoff` or an explicit `--state-dir`.

Do not edit personal CLI configuration, install plugins, choose a different global model, or broaden permissions as part of a handoff. Codex's CLI adapter defaults to read-only with no interactive approval UI; Claude defaults to `dontAsk`. Broader policies require user authorization. A user asking to improve this plugin is a development request, not an instruction to launch a controlled task.
