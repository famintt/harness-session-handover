# Harness session handover · Claude Code 1.5.1

在新聊天输入 `/handoff`，由本地插件列出所有可读取、未归档的主会话，每项带序号。输入 `/handoff 3`，或告诉当前模型“继续第 3 个”，即可选定来源并在当前聊天继续。列出和读取记录不请求旧模型，即使旧聊天彻底卡住也可接手。

项目主页与下载：[famintt/harness-session-handover](https://github.com/famintt/harness-session-handover) · [Releases](https://github.com/famintt/harness-session-handover/releases)

## 推荐流程：在新聊天选择来源

1. 新建 Claude Code 聊天，可以在 VS Code 或 CLI 中操作。
2. 输入 `/handoff`。本地命令显示编号、标题、工作目录和会话 ID；它不发送模型请求。
3. 输入 `/handoff 3` 选择第 3 项。插件读取来源日志、保存摘要，并通过宿主接口把接手提示送入当前新聊天。部分宿主禁止命令处理过程中直接提交消息，此时完整摘要保留在当前上下文，按提示发送一句“继续”即可开始。不会再创建第二个接手聊天。
4. 也可说“继续第 3 个”。列表给当前模型保留了固定快照及选择方式；模型通过正常工具调用读取对应摘要，直接继续当前任务。

列表编号固定绑定本次快照中的会话 ID，不会在选择时按最新排序重算。每次重新输入 `/handoff` 会生成新列表；选择仍会核对来源未被归档。选择当前聊天自身会被拒绝，并提示先新开聊天。相同来源到相同接手聊天的重复提交会被阻止，结果不明时先检查已有接手内容。

来源范围是当前执行环境可访问的 Claude 本地记录。默认不再限制为最近 50 项；同时读取 Claude 原生归档标记与 VS Code 隐藏会话集合。损坏、子代理或无法验证工作目录的记录不列入。无法读取已存在的归档库时会报告错误，不把它当作“全部未归档”。

`/handoff panel` 可打开独立来源选择面板。整个宿主也失去响应时，可从插件目录运行 `node bin/open-handoff-panel.mjs`，无需向任何模型发送命令。这个备用入口启动本地后台服务，给出地址与回执路径，然后返回。

## 安装原生命令

运行需要 Node.js 22.x（≥22.19）或 ≥24，不需要 `npm install`。聊天内的原生命令需要宿主支持插件 modules 与 `command.register`。选择后优先使用带用户动作授权的 `prompt.submit`；宿主明确禁止在命令处理器提交时，通过命令的上下文结果载入摘要，等待下一条普通用户消息。其他拒绝或失败不会改走这条路径，也不会自动重试。旧宿主仍可独立运行本地恢复面板。

使用以下命令从 GitHub 添加插件市场并安装。离线安装可从 [GitHub Release](https://github.com/famintt/harness-session-handover/releases/tag/v1.5.1) 下载 `harness-session-handover-claude-code-1.5.1.zip`，按本节的离线安装步骤加载。

```sh
claude plugin marketplace add famintt/harness-session-handover
claude plugin install harness-session-handover@harness-session-handover --scope user
```

从插件实际安装目录运行迁移检查：

```sh
node bin/install-handoff.mjs
```

默认使用原生命令模式，仅清理本插件以前安装且哈希仍相符的 `commands/handoff.md` 别名，避免它遮住本地命令；不存在旧别名时无需创建用户命令。已有用户自己的同名命令或被改写的托管别名会保留并报冲突。安装器遵循 `CLAUDE_CONFIG_DIR`，也支持 `--claude-home DIR`。它不会修改模型、权限、认证或审批规则。

更新后重载 VS Code 或重开 CLI，再在新聊天使用：

```text
/handoff
/handoff 3
/handoff panel
```

`node bin/install-handoff.mjs --status` 检查旧别名状态；`--uninstall` 只移除未改写的托管别名，不卸载插件。旧宿主确需文本技能入口时，可显式运行 `--legacy-alias`，它把流程内容放进别名；该兼容入口仍依赖当前模型和正常工具能力，不具备原生命令的无模型执行保证。

文本兼容技能改名为 `/harness-session-handover:handoff-legacy`，避免占用原生 `/handoff` 名称。它依赖当前模型及正常工具能力。无需为了交接关闭审批或放宽已有工具权限。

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

1. 解压 `harness-session-handover-claude-code-1.5.1.zip`，进入其中的 `harness-session-handover/`。Windows 双击该目录中的 `open-handoff-panel.cmd`。其他系统，或从源码仓库的 `platforms/claude-code/` 运行时，在相应目录执行 `node bin/claude-recover.mjs panel --open`。保持服务窗口运行。
2. 在打开的本地页面选择来源聊天，核对工作目录。可填写备注，如“继续最后一个导出错误”。列表显示所有可读取的未归档主会话，并带序号。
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
| 编号快照与当前聊天接手回执 | `~/.session-handoff/claude-picker` |
| 关闭前台面板 | 在启动窗口按 `Ctrl+C`；后台启动器提供 PID 与回执供管理 |

通用参数放在子命令后，例如：

```sh
node bin/claude-recover.mjs panel --open --claude-home /data/claude --state-dir /data/handoff
```

原有受控 CLI 接口 `bin/handoff.mjs prepare/status/start/run` 继续保留；`node bin/handoff.mjs --help` 查看参数。`start/run` 是非交互式 CLI 任务控制器，不能当作 VS Code 原生聊天。只有明确传 `--auto` 才会自动轮换，且由 `--max-handoffs` 限制次数。

## 数据处理与防重复

- 摘要最多 20,000 字符，保留最早目标、最近用户纠正、助手进度、已有压缩摘要和有限工具文本。它是规则摘取，附件、未落盘内容和部分历史可能遗漏。
- 跳过思考、图片和子代理记录；隐藏常见密钥格式。格式匹配不能保证识别所有敏感内容，分享摘要前应自行核对。
- 来源必须明确选择；保存成功后才请求打开目标。原聊天日志和全局模型、认证配置不被修改。
- 外部面板为每个来源保留一次启动尝试；聊天内选择器按“来源 + 当前接手聊天”持久防重。并发点击、刷新、重启和后续保存不会清除已有提交记录。结果不明时先查看已打开的聊天或终端，再使用保存文档手动接手。
- 本地 HTTP 接口使用随机令牌，拒绝无令牌、外部 Origin 和错误 Host 请求。插件自身不把聊天日志上传到服务器；发送接手提示后，由 Claude Code 按自身配置处理模型请求。
- 终端回执只表明进程启动，VS Code 回执只表明已请求打开草稿，均不代表原任务完成。

## 更新与卸载

GitHub 市场安装可运行：

```sh
claude plugin marketplace update harness-session-handover
claude plugin update harness-session-handover@harness-session-handover
```

离线安装请解压新版本到固定目录，并更新 `harness-session-handover-local` 市场。更新前结束正在运行的任务，更新后新建聊天；如果扩展仍显示旧入口，可重新加载 VS Code 窗口。

从新插件目录再次运行 `node bin/install-handoff.mjs`，将本插件拥有且未改写的旧文本别名迁移到原生命令。卸载插件前，可用 `node bin/install-handoff.mjs --uninstall` 移除未被用户改写的短别名；用户改写和其他同名文件会保留。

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
