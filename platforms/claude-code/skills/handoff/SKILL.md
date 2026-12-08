---
name: handoff
description: "Save progress or continue work in a fresh Claude Code session for 交接继续、换个新聊天继续 or 保存进度. Editing this plugin does not request a handoff."
---

# Harness session handover · Claude Code 会话交接

区分“只保存”和“保存并继续”；裸调用表示保存并继续。保留原目标、工作目录、模型和用户限制。来源 ID 取自 SessionStart hook 的已验证上下文；缺失时不要猜测或使用最新会话代替。

## VS Code 图形聊天或旧模型无响应

使用插件根目录的 open-handoff-panel.cmd，或 node bin/claude-recover.mjs panel --open。面板不依赖旧模型回复，也不依赖 CLI 安装。默认的 VS Code 入口先保存本地摘要，再请求打开新的 Claude 聊天并预填交接提示。

用户应先在 VS Code 打开来源项目、停止旧运行，再在面板勾选确认。新聊天需要用户核对工作目录、模型和权限后点发送。链接不能自动发送或继承模型、权限，没有目标会话创建成功的确认回执。不要把“请求打开”报告为“已经开始工作”。

面板明确选择来源，支持备注和“仅保存交接”。若链接失败，用户可从面板复制提示，在原项目手工新建聊天后粘贴。先检查已有目标，避免重复。

## 正常聊天中保存摘要

在原目录 work/session-handoff/ 的唯一子目录写 UTF-8 摘要，最多 20,000 字符。写清原目标和限制、工作目录和文件、已完成事项与验证、未完成工作和下一步；注明交接动作已经完成。不要复制凭据。

用 hook 给出的 prepare 参数向量保存记录，替换真实摘要文件，保持已知 model、permission-mode、effort。prepare 只保存；用户只要保存时报告文档路径即可。

用户通过 VS Code 图形聊天续作时使用上面的面板。需要独立可见终端时可在面板改选终端入口。不要自行推断旧运行已停止。

原有 node <bin/handoff.mjs> start --record ID 仅供明确需要受控 CLI print 续接时使用，不能描述为 VS Code 原生聊天。重复前先查 status；已有目标或 launching/uncertain 记录时先检查目标。只有明确要求自动轮换才使用 --auto，并设有限次数。

入口、可选本地市场安装、目录和验证边界见包根目录 README.md。
