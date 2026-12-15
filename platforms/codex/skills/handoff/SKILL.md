---
name: handoff
description: "In a new/current chat, list all unarchived chats with stable numbers, then read the selected history and continue here without the old model. Use for $handoff, 交接继续, 继续第N个, 保存进度, or explicit session handoff requests. Only an explicit request to open another new chat uses the separate save-and-create workflow. Plugin maintenance requests do not execute handoff."
---

# Harness session handover · 一句话交接

Make a handoff an action the assistant completes, not a set of commands for the user to copy. Respond in the user's language.

The skill's short name is `handoff`. In Codex CLI, invoke it with `$handoff` or select it through `/skills`. A literal `/handoff` is a handoff request if the host delivers it to the assistant, but this plugin cannot register a new bare slash command in a host that rejects unknown commands. Do not claim that installing the plugin adds such a CLI command.

The default is a receiving-chat picker: the user opens a new chat, invokes this skill, and selects an old chat. Read saved history without asking the old model to respond. Continue in the current receiving chat. The existing panel remains an optional separate recovery route.

## Choose the requested action

- **Bare `$handoff`, a delivered literal `/handoff`, skill selection, or “交接继续” with no explicit new-chat request**: follow [current-chat selection](references/current-chat.md). Run the installed `bin/current-chat-picker.mjs` using `capture` on active desktop history (`archived: false`) or `list` for local logs. Display only the returned `text` and wait for a number. Never list archived pages, raw history, sidebar items or index entries. If the picker fails, stop and report the error.
- **`$handoff N` / “继续第 N 个” after a listing**: resolve N against that displayed snapshot, read the selected source, and continue the underlying task in this current chat. Do not create, open, switch, or message another chat.
- **Explicit “把当前聊天交接到另一个新聊天” / “换个新聊天继续” / “handoff into a fresh chat”**: use the save-and-create workflow below. Save the latest progress, create a fresh chat, send the continuation as its initial prompt, and open it. This is authorization to create that one chat.
- **“保存进度” / “只保存，不开新聊天”**: save a new snapshot and report its location. Do not create a chat.
- **“继续上次交接”**: inspect the identified/latest relevant receipt in the current workspace. Open an existing destination if one exists; start a saved, not-yet-launched handoff when that is what the user requested. Do not use another project's latest record.
- A request about the plugin itself, including editing or debugging it, means work on the plugin; it does not mean execute a handoff.

One handoff does not authorize recurring handoffs, background monitoring, or automatic rotation. Configure those only if expressly requested, with a stopping condition.

The remaining sections apply only to explicit save-only or save-and-create requests. A source selection stays in this chat and uses the current-chat reference.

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
