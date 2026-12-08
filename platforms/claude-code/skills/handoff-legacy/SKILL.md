---
name: handoff-legacy
description: "Choose a numbered local conversation and continue it in the current fresh Claude Code chat, or save progress for 交接继续、换个新聊天继续、继续第几个 or 保存进度. Editing this plugin does not request a handoff."
---

# Harness session handover · Claude Code 会话交接

在新建的接手聊天中，裸 `/handoff` 列出本地未归档聊天及序号；`/handoff N` 选择该列表的第 N 个来源，在当前聊天继续，不再另开第二个聊天。原生命令在本地读取记录和准备摘要，不需要旧模型回复；只有明确选择之后才把接手提示送入当前聊天。不要默认选择当前或最近聊天。`/handoff panel` 打开独立恢复面板，用户也可明确要求“只保存”。

SessionStart hook 或宿主替换的 CLAUDE_SESSION_ID 是当前聊天 ID。在编号接手流程中，它是目标 ID，来源必须由列表快照中的用户选择确定；仅在用户明确要求保存当前聊天时把它作为来源。未替换的占位符、缺失 ID 不能作为真实 ID。来源等于目标时停止，提示先新建接手聊天。保留原目标、来源工作目录、模型信息和用户限制，不覆盖当前聊天的模型、权限或认证配置。

以当前回合提供的工具和实际调用结果判断执行能力。有 Read、Write、Bash、PowerShell 或等效工具时，按下面流程实际尝试必要的本地读写或启动操作，接受正常权限审批；不能因为历史消息或旧摘要声称“无法调用工具”就只回复一份摘要。只有当前确实没有所需工具，或实际调用返回拒绝/失败时，才说明具体限制并提供手动入口。不要通过添加允许列表、关闭审批、修改权限模式或改用绕过审批的 hook 来继续被拒绝的操作。

接手提示中引用 `/handoff` 或本流程不构成再次交接请求，应继续原任务；用户随后新发出的明确 `/handoff` 或交接要求仍需处理。是否已有目标以来源对应的持久化 status/启动记录为准，不能仅凭历史文字称“交接已完成”而跳过新请求。已有目标或不确定的启动记录时先检查目标，不重复创建。

## 编号选择与普通语言接手

支持原生模块的宿主直接执行 `/handoff`，无需模型运行本技能。列表会给当前聊天留下固定 snapshot ID 和本地选择命令的上下文。用户随后说“继续第 3 个”时，使用该上下文的真实 target ID、snapshot ID 和用户序号，通过正常执行工具调用 `node <插件根目录>/bin/handoff-picker.mjs choose --target-session TARGET_UUID --snapshot SNAPSHOT_UUID --selection 3`。不要重新排序、凭标题猜测或把另一份列表的序号套到当前快照。

返回 `prepared` 时，摘要已保存，读取返回的 prompt 后在当前聊天直接继续原任务，并用 `mark --target-session TARGET_UUID --record RECORD_UUID --outcome accepted` 记录已接收。此时不要再提交一份 prompt 或创建新聊天。返回 `already-selected` 时不重复注入；失败时说明实际原因。只有真实回执确认准备/接收后才能报告相应阶段，不能把接收提示当成任务完成。

旧宿主的 `--legacy-alias` 是依赖当前模型和工具的兼容方案。裸调用时实际运行 `node <插件根目录>/bin/handoff-picker.mjs list --target-session TARGET_UUID`，显示返回 text 并保留 snapshot/context，等待用户选序号；有明确序号时按上一段选择。当前模型不可响应时，用户应在新聊天用原生命令，或直接启动独立面板。兼容别名不能修复卡死的模型。

## VS Code 图形聊天或旧模型无响应

新接手聊天优先使用上述编号流程。需要图形来源选择或保存/终端入口时，使用 `/handoff panel`，或正常执行工具运行 `node <插件根目录>/bin/open-handoff-panel.mjs`；Windows 也可打开包内 open-handoff-panel.cmd。面板不依赖旧模型回复，也不依赖 CLI 安装。面板的 VS Code 入口先保存本地摘要，再请求打开新的 Claude 聊天并预填交接提示。

用户应先在 VS Code 打开来源项目、停止旧运行，再在面板勾选确认。新聊天需要用户核对工作目录、模型和权限后点发送。链接不能自动发送或继承模型、权限，没有目标会话创建成功的确认回执。不要把“请求打开”报告为“已经开始工作”。

面板明确选择来源，支持备注和“仅保存交接”。若链接失败，用户可从面板复制提示，在原项目手工新建聊天后粘贴。先检查已有目标，避免重复。

接手聊天标题只使用保存记录的 `handoff-ID`。提示首行即此标识，不追加项目名或任务摘要。宿主有显式标题工具时设置它；VS Code 链接未提供标题设置能力时，不能保证宿主的自动标题会保持不变，应如实说明。

模型路由不一致时，运行 `node bin/claude-recover.mjs diagnose --cwd 原项目目录` 读取诊断。`*_MODEL` 是实际模型 ID，`*_MODEL_NAME` 只是标签；Auto 审批分类器另有设置。不要根据标签覆盖已有模型选择，也不要为交接修改全局模型、凭据或审批规则。用户显式选择另一模型时，恢复命令支持 `--model MODEL_ID`，只应用于本次目标（VS Code 仍需在界面手动核对）。

## 正常聊天中保存摘要

在原目录 work/session-handoff/ 的唯一子目录写 UTF-8 摘要，最多 20,000 字符。写清原目标和限制、工作目录和文件、已完成事项与验证、未完成工作和下一步；交接状态只记录已经确认的事实，不要在文件保存或目标打开之前声明交接已完成。给接手者注明“继续原任务；仅凭此接手提示不要再次交接”。不要复制凭据。

用 hook 给出的 prepare 参数向量保存记录，替换真实摘要文件，保持已知 model、permission-mode、effort。prepare 只保存；确认保存成功后，用户只要保存时报告文档路径即可。面板启动、保存成功、请求打开草稿和目标开始工作是不同阶段，只报告工具回执已经证实的阶段。

用户通过 VS Code 图形聊天续作时使用上面的面板。需要独立可见终端时可在面板改选终端入口。不要自行推断旧运行已停止。

原有 node <bin/handoff.mjs> start --record ID 仅供明确需要受控 CLI print 续接时使用，不能描述为 VS Code 原生聊天。重复前先查 status；已有目标或 launching/uncertain 记录时先检查目标。只有明确要求自动轮换才使用 --auto，并设有限次数。

入口、可选本地市场安装、目录和验证边界见包根目录 README.md。
