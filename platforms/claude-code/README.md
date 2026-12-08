# Harness session handover · Claude Code 1.4.0

当旧聊天过长或模型无响应时，从 Claude Code 的本地记录生成交接文档，在新聊天继续原任务。支持外部恢复面板、VS Code 新聊天草稿和 Windows 交互终端。安装短命令后可在 VS Code 和 Claude CLI 输入 `/handoff`；插件原生命令 `/harness-session-handover:handoff` 继续可用。

项目主页与下载：[famintt/harness-session-handover](https://github.com/famintt/harness-session-handover) · [Releases](https://github.com/famintt/harness-session-handover/releases)

## 选择入口

| 需要做什么 | 使用方式 | 前提 |
| --- | --- | --- |
| 旧模型卡住，在 VS Code 新聊天接手 | 外部恢复面板，选择 VS Code | Node.js 22.x（≥22.19）或 ≥24、Claude Code VS Code 扩展和本地聊天日志 |
| 在 Windows 新终端接手 | 外部恢复面板，选择独立终端 | 上述 Node.js、PowerShell、已登录的原生 `claude.exe` |
| 旧聊天正常响应，用一句话保存/交接 | 安装下面的短别名后运行 `/handoff` | Claude Code CLI 或 VS Code 扩展；创建新图形聊天仍需在面板确认 |
| 只保存交接文档 | 面板的“仅保存交接”，或 CLI `save` | Node.js 和本地聊天日志，无需 Claude CLI |

运行时只使用 Node.js 标准库，不需要 `npm install`。Windows 有双击入口；macOS/Linux 可以运行本地面板与保存功能，VS Code 链接由系统处理，其实际打开行为未在这两个系统验收。**自动打开独立交互终端只支持 Windows。**

## 安装技能

从 GitHub 市场安装：

```sh
claude plugin marketplace add famintt/harness-session-handover
claude plugin install harness-session-handover@harness-session-handover --scope user
```

安装后按下一节添加 `/handoff` 短别名，再新建 Claude 聊天使用。若尚未添加别名，插件原生命令 `/harness-session-handover:handoff` 也可执行同一流程。

### 安装简短的 `/handoff`

Claude 为插件技能保留命名空间，无法通过插件清单把原生命令变成无前缀名称。此包提供单独的用户级别名安装器，Windows、macOS、Linux 使用同一命令。在解压后固定保存的 `harness-session-handover/` 内运行：

```sh
node bin/install-handoff.mjs
```

若从市场安装，可在插件实际安装目录运行同一脚本；后续市场更新使目录变化时，应从新目录重新运行。安装器只写入当前 Claude 数据目录中的 `commands/handoff.md` 和归属记录，不修改 `settings.json`、模型、权限、认证或插件启用列表。默认使用 `CLAUDE_CONFIG_DIR`，未设置时为 `~/.claude`；可用 `--claude-home DIR` 显式选择。别名引用实际插件目录，因此请保留该目录。

重新打开聊天后，在 VS Code 或 Claude CLI 使用：

```text
/handoff
/handoff 只保存进度，不开新聊天
/handoff 继续处理最后一个失败检查
```

裸调用表示保存并继续。安装器遇到已有 `commands/handoff.md`、`commands/handoff/`、`skills/handoff/` 或被用户修改的托管别名会报告冲突并保持原文件。它不会猜测哪个同名命令该被替换；此时仍可使用原生带前缀命令。项目自身的同名命令/技能可能遮盖用户级别名，应在对应项目核对。

同一脚本再次运行会保持一致，或更新仍由本插件管理且未被改写的别名。检查和移除也只针对该别名：

```sh
node bin/install-handoff.mjs --status
node bin/install-handoff.mjs --uninstall
```

没有单独 Claude CLI 时，也可用 Node 安装别名；VS Code 扩展自带 Claude Code。别名可读取包内交接流程，但真正新开图形聊天仍使用恢复面板，不会偷偷自动发送。

也可在 Claude Code 的 `/plugins` 界面管理市场和启用状态。`SessionStart` hook 只向聊天提供当前来源 ID 与保存命令，不会自行创建聊天或启用自动轮换。

使用 Release ZIP 离线安装时，解压到固定目录，进入 ZIP 自带的 `harness-session-handover/` 内层目录；其中应直接看到 `.claude-plugin/`、`bin/` 和本 README。市场路径必须指向这个内层目录，将下面的示例替换为实际路径：

```powershell
claude plugin marketplace add "C:/Tools/harness-session-handover-claude-code/harness-session-handover"
claude plugin install harness-session-handover@harness-session-handover-local --scope user
```

两个市场提供同名插件，选择一种安装来源即可。`--plugin-dir` 仅为当前 Claude CLI 会话临时加载；若需要 VS Code 扩展也发现技能，应使用上面的用户级安装。此 ZIP 是 Claude 原生插件及恢复工具，不是 VSIX。

## 从旧名称迁移

旧插件名为 `session-handoff`。先结束正在执行的任务、关闭旧恢复面板，在 `/plugins` 中停用或移除旧实例，再按上面的新名称安装；避免两个同功能插件同时启用、重复加载 SessionStart hook。

如果旧版本来自 `session-handoff` GitHub 市场，可运行：

```sh
claude plugin uninstall session-handoff@session-handoff
```

若旧版本来自离线市场 `session-handoff-local` 或更早的 `xinchi-handoff-local`，将 `@` 后的市场名替换为实际来源。新版本继续使用 `~/.session-handoff/claude-recovery` 及原有防重复状态，脚本名和 `SESSION_HANDOFF_*` 环境变量也保持兼容；不要删除这些记录或另建空状态目录来迁移。已成功或结果不明的启动尝试会继续阻止重复创建。

## 用恢复面板交接

1. 下载 Release 中的 `harness-session-handover-claude-code-1.4.0.zip` 并解压，进入其中的 `harness-session-handover/`。Windows 双击该目录中的 `open-handoff-panel.cmd`；其他系统，或从源码仓库的 `platforms/claude-code/` 运行时，在相应目录执行 `node bin/claude-recover.mjs panel --open`。保持服务窗口运行。
2. 在打开的本地页面选择来源聊天，核对工作目录。可填写备注，如“继续最后一个导出错误”。列表最多显示 50 个可识别的近期主会话。
3. “仅保存交接”会生成本地摘要，不打开聊天。需要继续时，先停止旧运行，在 VS Code 打开原项目，再勾选停止确认。
4. 默认点击“保存并在 VS Code 新开聊天”。程序保存文档，再通过 `vscode://anthropic.claude-code/open?prompt=...` 请求打开新聊天草稿。
5. 在新聊天核对目录、模型和权限，点击发送。此链接**不会自动发送，也不能继承模型或权限**。面板没有来自扩展的创建成功回执，因此“已请求打开”不等于已开始工作。

所有新交接记录的标题和接手提示首行均为 `handoff-ID`，不拼接项目名或摘要。已核对的 VS Code 扩展 2.1.337 的 `/open` 链接只接受 `prompt` 和现有 `session`，没有设置新聊天标题的参数；因此图形聊天的最终自动标题仍由宿主决定。接手提示会要求在有宿主重命名能力时设置准确标题，必要时可手动用首行标识重命名。交互终端和受控 CLI 会先读取 `--help`，支持 `--name` 时显式设置该标题，不支持时保留首行标识。

如果系统未打开 VS Code、打开了错误窗口或扩展不支持该链接，从“查看或复制接手提示”复制文本，在原项目的新 Claude 聊天中粘贴；先检查已打开的聊天，避免重复创建。协议兼容依据曾核对的 Claude Code VS Code 扩展 2.1.337，其他版本可能不同。

独立面板不在 VS Code 侧栏内，不依赖旧模型回复，也不要求单独安装 Claude CLI。Remote SSH、WSL、容器和自定义数据目录，需要在能读取对应日志及交接文档的环境运行；不会跨主机自动取回记录。

## Windows 独立终端

在面板改选“独立 Claude Code 交互终端”，停止旧运行后点击“交接并新开终端”。程序在原目录打开 PowerShell，使用新的会话 UUID 启动交互式 Claude Code。

该方式要求原生 `claude.exe` 在 PATH 中，也可用 `SESSION_HANDOFF_CLAUDE_EXE` 环境变量或 `--executable` 参数指定绝对路径。`.cmd`、`.bat`、`.ps1` 包装脚本不适用于该入口。最近实际模型与可识别权限会传给新终端；缺少权限记录时使用 `manual`，不猜测 effort。若原会话依赖临时环境变量，请从同一个环境启动面板。新终端仍可能需要完成登录、目录信任或权限确认。

## CLI 与数据目录

以下命令均在本平台目录运行，将 `UUID` 替换为 `list` 返回的来源 ID：

```sh
node bin/claude-recover.mjs list
node bin/claude-recover.mjs save --source-session UUID --note "继续最后一个错误"
node bin/claude-recover.mjs recover --source-session UUID --stopped --target vscode
node bin/claude-recover.mjs recover --source-session UUID --stopped --target terminal
node bin/claude-recover.mjs status --source-session UUID
node bin/claude-recover.mjs diagnose --cwd /absolute/project
```

`recover` 默认目标为 `vscode`。只有确认旧运行已停止时才能传 `--stopped`。

### 模型路由核对

插件保留日志中记录的实际模型 ID，不把界面标签当作请求 ID，也不为某个提供商硬编码模型。若用户明确选择另一个模型，可在本次恢复使用 `recover --source-session UUID --stopped --target terminal --model MODEL_ID`。该选择仅保存在本次交接记录并作为启动参数传给终端；VS Code 入口只把选择写入接手提示，仍须用户在界面设置。

`diagnose` 是不发模型请求、不写配置的静态检查。默认读取用户 `settings.json`；给出 `--cwd` 时也检查该目录的 `.claude/settings.json` 与 `.claude/settings.local.json`。它只输出模型选择、family 映射、显示标签、子代理和独立 Auto 分类器字段，隐藏其他环境变量，不输出地址或凭据。它不会查询服务器的可用模型列表，也未读取受管理策略、服务器配置或当前聊天覆盖，不能证明实际网络请求已按这些值路由。

- `ANTHROPIC_DEFAULT_OPUS_MODEL` 等 `*_MODEL` 是实际模型 ID；相应 `*_MODEL_NAME` 只改显示标签。二者不同可以是正常命名，也可能把“想用的 ID”误填成标签。检查提供商支持后修正实际 ID；诊断不会替你修改。
- 主聊天、子代理和 Auto 审批分类器可以使用不同模型。`CLAUDE_CODE_AUTO_MODE_MODEL` 显式设置分类器完整 ID，适用于支持该选项的宿主；服务器配置和组织策略可能覆盖它。提供商还需要兼容分类器请求和响应格式。
- 遇到错误时优先核对上述路由。不要为消除路由错误关闭审批或放宽权限，插件也不会这样做。

官方说明：[模型配置](https://code.claude.com/docs/en/model-config)、[Auto 分类器模型](https://code.claude.com/docs/en/permission-modes#choose-the-classifier-model)。

| 数据或设置 | 默认位置 / 选项 |
| --- | --- |
| 原始会话记录 | `~/.claude/projects` |
| 自定义 Claude 数据目录 | `CLAUDE_CONFIG_DIR` 或 `--claude-home DIR` |
| 恢复摘要、提示和防重复记录 | `~/.session-handoff/claude-recovery`，可用 `--state-dir DIR` 指定 |
| 面板监听 | `127.0.0.1` 的随机端口，或 `panel --port PORT` |
| 关闭面板 | 在启动窗口按 `Ctrl+C` |

通用参数放在子命令后，例如：

```sh
node bin/claude-recover.mjs panel --open --claude-home /data/claude --state-dir /data/handoff
```

原有受控 CLI 接口 `bin/handoff.mjs prepare/status/start/run` 继续保留；`node bin/handoff.mjs --help` 查看参数。`start/run` 是非交互式 CLI 任务控制器，不能当作 VS Code 原生聊天。只有明确传 `--auto` 才会自动轮换，且由 `--max-handoffs` 限制次数。

## 数据处理与防重复

- 摘要最多 20,000 字符，保留最早目标、最近用户纠正、助手进度、已有压缩摘要和有限工具文本。它是规则摘取，附件、未落盘内容和部分历史可能遗漏。
- 跳过思考、图片和子代理记录；隐藏常见密钥格式。格式匹配不能保证识别所有敏感内容，分享摘要前应自行核对。
- 来源必须明确选择；保存成功后才请求打开目标。原聊天日志和全局模型、认证配置不被修改。
- 每个来源只允许一次启动尝试。并发点击、刷新、重启和后续保存不会清除该记录，两个接手入口共用这项限制。结果不明时先查看已打开的聊天或终端，再使用保存文档手动接手。
- 本地 HTTP 接口使用随机令牌，拒绝无令牌、外部 Origin 和错误 Host 请求。插件自身不把聊天日志上传到服务器；发送接手提示后，由 Claude Code 按自身配置处理模型请求。
- 终端回执只表明进程启动，VS Code 回执只表明已请求打开草稿，均不代表原任务完成。

## 更新与卸载

GitHub 市场安装可运行：

```sh
claude plugin marketplace update harness-session-handover
claude plugin update harness-session-handover@harness-session-handover
```

离线安装请解压新版本到固定目录，并更新 `harness-session-handover-local` 市场。更新前结束正在运行的任务，更新后新建聊天；如果扩展仍显示旧入口，可重新加载 VS Code 窗口。

如果安装了短命令，从新插件目录再次运行 `node bin/install-handoff.mjs` 更新引用。卸载插件前，可用 `node bin/install-handoff.mjs --uninstall` 移除未被用户改写的短别名；用户改写和其他同名文件会保留。

卸载技能：`claude plugin uninstall harness-session-handover@harness-session-handover`（离线来源使用 `harness-session-handover-local`）。关闭恢复面板后即可停止外部服务。卸载不会删除原会话或 `~/.session-handoff` 中的交接文档。

## 验证与开发

Release ZIP 不包含测试文件。使用 Git 克隆或下载完整源码后，在仓库的 `platforms/claude-code/` 目录运行：

```sh
node --test tests/*.test.mjs
```

插件清单验证在源码平台目录和 Release 解压后的 `harness-session-handover/` 目录均可执行（需要 Claude CLI）：

```sh
claude plugin validate .claude-plugin/plugin.json
claude plugin validate .claude-plugin/marketplace.json
```

测试使用合成日志、隔离临时目录、模拟进程和本机 HTTP 服务，覆盖保存/恢复、防重复、来源隔离、密钥隐藏、VS Code URI、终端参数、受控 CLI 与失败处理。测试不会读取个人会话、发送模型请求或打开真实接手窗口。发布验证不能替代你的宿主版本上的完整交接验收。

官方参考：[插件市场](https://code.claude.com/docs/en/plugin-marketplaces)、[VS Code 扩展](https://code.claude.com/docs/en/vs-code)、[CLI 参数](https://code.claude.com/docs/en/cli-reference)。MIT License，维护者 famintt。
