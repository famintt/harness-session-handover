---
name: handoff
description: "Save current progress and continue in a fresh chat. Use for 交接继续、换个新聊天继续、保存进度 or explicit session handoff requests. In Codex desktop, create and open a native chat with the summary and next action. Requests to explain, repair or modify this plugin do not themselves request a handoff."
---

# Harness session handover · 一句话交接

Make a handoff an action the assistant completes, not a set of commands for the user to copy. Respond in the user's language.

The skill's short name is `handoff`. In Codex CLI, invoke it with `$handoff` or select it through `/skills`. A literal `/handoff` is a handoff request if the host delivers it to the assistant, but this plugin cannot register a new bare slash command in a host that rejects unknown commands. Do not claim that installing the plugin adds such a CLI command.

For a request to recover when the old model is unresponsive, the plugin also provides the native “Harness session handover” panel. Its button reads local records and sends to a new chat without running this skill in the stalled chat. Direct the user to that installed panel when available; do not describe sending a prompt to the stalled model as equivalent to a clickable recovery button. The workflows below remain for normal conversational handoff requests.

## Choose the requested action

- **“交接继续” / “换个新聊天继续” / “handoff and continue”**: save the latest progress, create a fresh chat, send the continuation as its initial prompt, and open it. This is authorization to create that one chat; do not ask again whether to start it.
- **“保存进度” / “只保存，不开新聊天”**: save a new snapshot and report its location. Do not create a chat.
- **“继续上次交接”**: inspect the identified/latest relevant receipt in the current workspace. Open an existing destination if one exists; start a saved, not-yet-launched handoff when that is what the user requested. Do not use another project's latest record.
- A bare invocation with no other request means save and continue. A request about the plugin itself, including editing or debugging it, means work on the plugin; it does not mean execute a handoff.

One handoff does not authorize recurring handoffs, background monitoring, or automatic rotation. Configure those only if expressly requested, with a stopping condition.

## Capture useful context

Write a UTF-8 summary in the original workspace, using a unique subdirectory under `work/session-handoff/` for each new snapshot. Keep the summary at most 20,000 characters. Include:

- The underlying user objective and explicit constraints, not just the request to hand off.
- The original absolute workspace, relevant files and outputs, and verified source chat ID when available.
- Completed work, decisions and reasons, and validation results; distinguish verified facts from assumptions.
- Remaining work, blockers, and the first concrete action the new chat should take.
- Any active background process or other agent that could still be writing, so continuation does not repeat or race that work.

Reference additional workspace documents if needed, but include enough context directly in the summary for the next chat to begin. Do not include credentials. State that the request to hand off is already being fulfilled, so the new chat should continue the underlying task rather than hand off again. If the task is already complete, say so; do not invent work.

## Choose the available destination

**Codex desktop:** discover native `create_thread`, `list_projects`, and `navigate_to_codex_page` tools and read [desktop workflow](references/desktop.md). Prefer this route when available. It does not require a CLI installation, hook, or source session ID. Never replace a requested visible chat with a hidden CLI process without explaining the difference.

**Codex CLI / Claude Code, or an explicitly requested controlled CLI run:** read [CLI workflow](references/cli.md). Preserve the existing CLI state machine and permission choices. Desktop and CLI records are separate.

Do not change global models, authentication, or permissions as part of a handoff. Keep the source chat intact. Report what actually happened: saved, queued, created/opened, or blocked; creating a chat does not mean its task has finished.
