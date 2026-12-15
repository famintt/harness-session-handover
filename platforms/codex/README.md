# Harness session handover for Codex

在当前新聊天选择一个旧聊天，读取已保存的历史后接着做。版本 **1.5.1**，MIT 许可证，Node.js **^22.19.0 或 >=24.0.0**。无需安装 npm 依赖。

- **默认入口**：先开一个新聊天，输入 `$handoff` 或选择 `handoff` 技能。助手列出全部未归档聊天并编号；回复“继续第 3 个”或 `$handoff 3`，就在当前聊天继续。
- **旧模型已卡住**：同样在新聊天选择来源；读取的是已保存历史，不请求旧模型回应。桌面优先使用原生聊天列表和历史工具，CLI 使用本地日志。
- **明确要另开新聊天**：说“把当前聊天交接到另一个新聊天”或“换个新聊天继续”，仍使用原来的保存、创建和打开流程。
- **只想备份**：说“只保存进度，不开新聊天”，或在面板点击“仅保存交接”。

项目主页：[famintt/harness-session-handover](https://github.com/famintt/harness-session-handover)。另外两个平台使用各自的安装包。

## 安装

### 从 GitHub 安装

支持 `codex plugin` 子命令的 Codex CLI 可直接安装 `v1.5.1`。命令语法已按 `codex-cli 0.174.0-alpha.17` 的帮助和隔离本地安装流程核对。离线安装见下一节。

```sh
codex plugin marketplace add famintt/harness-session-handover --ref v1.5.1
codex plugin add harness-session-handover@harness-session-handover
codex plugin list --marketplace harness-session-handover
```

第一条固定到本次发布版本，第二条安装插件。命令使用 `add`，不是 `install`。如果 `codex` 不在 PATH，可使用已安装的原生 Codex 可执行文件完整路径；先用 `codex plugin --help` 确认当前客户端有此功能。

### 从 Release ZIP 安装

从 [GitHub Release](https://github.com/famintt/harness-session-handover/releases/tag/v1.5.1) 下载 `harness-session-handover-codex-1.5.1.zip`，解压到固定目录。找到同时包含 `plugin.json`、`mcp.json`、`skills/` 和 `.agents/` 的 `harness-session-handover` 目录，用实际绝对路径替换下面示例中的路径。

```sh
codex plugin marketplace add "C:/plugins/harness-session-handover"
codex plugin add harness-session-handover@harness-session-handover
```

源码用户可对仓库根目录执行同样的 `marketplace add`；根市场会定位 `platforms/codex`。同一个市场名称不要同时配置多个来源；切换来源时先查看 `codex plugin marketplace list`，按当前客户端的 `marketplace remove --help` 移除原来源后再添加。

安装后确认插件已启用，在新聊天中使用；已有聊天未加载新技能或看不到面板时，结束正在进行的工作后重新打开 Codex。面板需要支持 MCP Apps 和相关桌面扩展的客户端，单纯安装 CLI 不会产生桌面侧栏按钮。

插件声明的 SessionStart hook 只向助手提供当前 session ID 和准备交接的参数，不启动模型、不创建聊天、不修改模型配置。客户端若要求信任 hook，按其提示确认；桌面面板和桌面自然语言交接不依赖该 hook。

## 更新与卸载

### 从旧名称迁移

项目现名为 **Harness session handover**，插件与市场标识为 `harness-session-handover`。如果以前安装过 `session-handoff`，先结束旧插件正在执行的交接，用 `codex plugin list` 查到旧插件的完整标识并移除，再安装本页的新名称，避免两份 hook 和面板同时加载。常见旧标识为 `session-handoff@session-handoff`；更早的本地包可能是 `session-handoff@xinchi-100`，只移除实际存在的那一个。若旧市场只用于这个插件，也可用 `codex plugin marketplace remove` 移除其对应市场；不要移除仍有其他插件使用的市场。

改名保留 `~/.session-handoff/`、工作区 `work/session-handoff/` 和原有回执格式，已有摘要和防重复记录继续有效，无需移动或删除。技能仍叫 `handoff`，中文请求“交接继续”不变。

### 更新当前名称的安装

结束正在运行的交接后再更新。固定到某个版本标签的 Git 市场不会因为刷新而自动切换到另一个 Release。升级时，先在 Releases 中确认目标标签，然后重新配置来源，将下面的 `TARGET_TAG` 替换为实际标签。

```sh
codex plugin remove harness-session-handover@harness-session-handover
codex plugin marketplace remove harness-session-handover
codex plugin marketplace add famintt/harness-session-handover --ref TARGET_TAG
codex plugin add harness-session-handover@harness-session-handover
```

如果最初明确选择跟踪某个分支，可以先执行 `codex plugin marketplace upgrade harness-session-handover` 刷新该 Git 来源，再执行 `codex plugin add harness-session-handover@harness-session-handover` 安装来源中的版本。`marketplace upgrade` 的作用是刷新已配置的 Git 快照，不会替你改变固定的标签。

ZIP 安装更新时，将新版完整解压到固定目录，再按上述移除插件、移除市场、重新添加本地目录和安装插件的顺序操作。不要把新旧文件混合覆盖。更新后重新打开客户端，并用 `codex plugin list --marketplace harness-session-handover` 检查版本。

卸载插件和本市场：

```sh
codex plugin remove harness-session-handover@harness-session-handover
codex plugin marketplace remove harness-session-handover
```

移除插件会删除它的安装缓存，交接文档与 `~/.session-handoff/` 中的回执会保留。不要为重试交接而删除已有回执；先确认是否已经创建接手聊天。

## 调用 handoff

插件的技能短名称统一为 **`handoff`**。官方 Codex CLI 使用 `$handoff`，或在 `/skills` 中选择 `handoff`；这些入口调用同一技能。

```text
$handoff
```

桌面可以选择 `handoff` 技能，或输入“交接继续”。若桌面版本把 `/handoff` 交给助手，技能按同一个请求处理。当前已核对的官方 CLI 没有注册插件裸 `/handoff` 的扩展接口，未知斜杠命令可能在到达助手之前被拦截；本插件不修改宿主、不安装包装器，也不宣称安装后 CLI 可使用 `/handoff`。入口依据见 [官方 Skills 文档](https://developers.openai.com/codex/skills) 和 [CLI 斜杠命令文档](https://developers.openai.com/codex/cli/slash-commands)。

在当前接手聊天输入 **`$handoff`**，先选择来源。列表保留来源标题并固定编号；后续新增聊天或更新时间变化不会把原编号指向另一个来源。选择后会重新检查归档状态，读取原聊天记录并保留目标、约束、工作目录、已完成事项、验证证据和剩余步骤，在当前聊天继续。当前聊天可以显示在列表中，但不能选自己。

| 请求 | 行为 |
| --- | --- |
| `$handoff` / 选择 `handoff` 技能 / `交接继续` | 列出全部未归档聊天和固定编号，等待选择 |
| `$handoff N` / `继续第 N 个` | 读取该编号来源的历史，在当前聊天继续 |
| `换个新聊天继续` / `把当前聊天交接到另一个新聊天` | 保存当前进度，创建并打开另一个新聊天 |
| `只保存进度，不开新聊天` | 只保存文档 |
| `继续上次交接` | 查看当前项目的回执；已有目标则打开它，尚未启动才创建 |

桌面端只查询各主机的未归档历史。插件按主机和聊天 ID 核对所有分页，本机还会核对 Codex 数据库和 `archived_sessions` 下的所有层级。同一聊天只要有一条记录标为归档，就会在编号前排除。无法核对的主机或分页会明确提示。

编号列表和面板只显示主聊天。子代理、后台审查和 `exec` 执行记录即使仍有活动日志也不会列出。CLI 还会核对日志头，未写入名称索引的正常聊天仍可列出。名称索引仅用于补充标题和时间。

列表生成后才归档的聊天无法通过旧编号或面板下拉选项交接，其他编号保持不变。取消归档后，重新运行 `$handoff` 即可刷新列表。

当前聊天默认目录可能与原目录不同。接手提示会明确原工作目录并要求在那里继续，不复制项目文件到新目录。选中远程来源不会自动切换当前执行主机；原目录无法访问时会说明所需主机或目录权限。选择流程保持当前模型、权限和聊天不变。

接手聊天标题统一为 `handoff-` 加 12 位记录标识，例如 `handoff-0123456789ab`。默认编号选择流程保留来源原始标题供核对；接手提示首行使用纯标识，若宿主提供 `set_thread_title` 等工具，就将当前接手聊天改成该标题，不加前后缀。明确新建聊天的旧流程通过创建工具设置同样的标题。面板新建扩展没有已验证的显式标题参数，仍使用标识首行并在接手后按宿主能力命名。

## 面板恢复：不等待旧模型

1. 打开来源聊天，在插件内容标签页或可用的全局插件入口打开 **Harness session handover**。具体入口位置由桌面版本决定。
2. 核对聊天标题和工作目录。全局入口或无法识别当前聊天时，从列表明确选择来源。列表仅显示本机未归档且仍有活动日志的聊天，归档项不会混入；明确来源 ID 的归档恢复仍保留，原数据不删除。
3. 可选填写备注，例如“继续排查最后一个报错”。
4. 点击 **仅保存交接**，或 **交接并新开聊天**。
5. 保存后可打开交接文档；请求被宿主接受后，到聊天列表检查接手聊天。

面板准备过程不调用旧模型，直接读取本地 JSONL 历史。它保留最早目标、最近用户纠正、助手进度、最近压缩摘要和有限工具结果，总长不超过 20,000 字符。内容可能省略附件、早期细节和未落盘输出，摘要保留原日志位置供核对。对仍可能写文件的旧运行，接手聊天应先检查状态，避免并发修改。

“交接请求已发送”只说明宿主接受请求，不代表新聊天完成任务。双击、刷新、重启和结果不明时不会自动再创建第二个目标；同一来源仍可继续保存新快照。结果不明时先检查聊天列表，不删除回执来盲目重试。

## 保存位置与权限

| 内容 | 默认位置 |
| --- | --- |
| 面板读取的本地记录 | `CODEX_HOME`，未设置时为 `~/.codex` 的 `sessions/`、`archived_sessions/` 和 `session_index.jsonl` |
| 面板与桌面回执、摘要、接手提示 | `~/.session-handoff/desktop/` |
| 当前聊天选择快照、来源接收记录和摘要 | `~/.session-handoff/codex-picker/` |
| 自然语言交接的工作区快照 | 原工作区 `work/session-handoff/` 下的独立子目录 |
| 受控 CLI 交接状态 | `~/.session-handoff/` |

面板服务可通过 `SESSION_HANDOFF_STATE_DIR` 指定自己的状态目录；CLI 命令可用 `--state-dir` 隔离。默认状态中保留旧回执，升级不清除它们。

原聊天及原日志保留。插件不写个人认证或全局模型配置。摘要会隐藏一些常见密钥格式并排除思考和图片，但不能保证识别所有敏感内容；保存的文档仍应按项目内容管理。点击继续后，摘要作为用户提示交给当前宿主及其配置的模型。

## 受控 CLI 入口（可选）

默认编号选择使用本地辅助脚本，由技能代为执行；它只读旧记录并保存选择状态，不启动另一个模型或聊天：

```sh
node bin/current-chat-picker.mjs list --target-session CURRENT_CHAT_UUID
node bin/current-chat-picker.mjs choose --target-session CURRENT_CHAT_UUID --snapshot SNAPSHOT_UUID --selection 3
node bin/current-chat-picker.mjs mark --target-session CURRENT_CHAT_UUID --record RECORD_UUID --outcome accepted
```

当前 ID 可来自已验证的宿主上下文或 `CODEX_THREAD_ID` / `CODEX_SESSION_ID`；没有该身份时不能用“最近聊天”替代。桌面原生列表另通过 `capture` 固定完整分页结果，原生历史读完后通过 `accept` 保存摘要。重复选择同一目标/来源返回已有接收记录，避免重复接手。

以下旧版受控运行路径仅用于明确要求新建受控会话的请求。它启动独立 CLI 子进程，需要目标 CLI 已安装并登录。从本插件目录执行：

```sh
node bin/handoff.mjs --help
node bin/handoff.mjs prepare --platform codex --source-session VERIFIED_SESSION_ID --summary-file ./handoff.md --cwd /absolute/project --sandbox read-only
node bin/handoff.mjs status
node bin/handoff.mjs start --record RECORD_ID
```

用真实来源 ID 替换 `VERIFIED_SESSION_ID`，用 `prepare` 返回的 ID 替换 `RECORD_ID`。Windows 工作目录可写成 `C:/projects/example`。`prepare` 只保存，`start` 才启动。CLI 记录为每个平台/来源 ID 一条，不会在重复准备时替换旧快照。

Codex CLI 续接会在新的 thread 上调用 `thread/name/set`，将标题设为提示首行的 `handoff-ID` 后再开始工作；结果中的 `titleStatus: applied` 表示命名请求成功。若旧 App Server 明确不支持该方法或尚不能为刚创建的会话命名，续接仍执行一次并返回 `titleStatus: unsupported`，此时标题由宿主生成。其他命名错误会在模型开始工作前停止，已有目标记录用于后续排查，不会重新创建一个目标。

高级选项和状态处理见 [CLI 工作流](skills/handoff/references/cli.md) 与 [Codex 适配器说明](adapters/codex/README.md)。默认 `read-only` + `never`；需要写文件时明确选择适当的已授权权限。只有用户明确要求时才使用 `--auto --max-handoffs N`；`--max-messages` 统计完成的助手消息数，不是供应商请求额度。认证、账户额度和普通限流错误不会自动轮换。

## 排障与兼容范围

| 现象 | 处理 |
| --- | --- |
| `codex plugin` 不存在 | 使用具备插件功能的客户端；仅复制 skill 无法提供面板 |
| 插件已安装但没有面板 | 确认已启用、Node 可被宿主找到，并在结束运行后重开客户端；CLI 本身没有桌面面板 |
| “当前界面暂不支持直接新开聊天” | 宿主未提供新聊天能力，仍可保存文档并手工在新聊天粘贴提示 |
| 无法读取所选聊天 | 确认记录位于当前机器/执行主机的 Codex 数据目录，且仍是支持的 JSONL 格式 |
| “上次创建结果需要检查” | 检查已有目标和保存回执，不要重复创建 |
| CLI 只找到 `.cmd` / `.bat` | 使用原生可执行文件的 `--executable` 路径，或在 WSL 使用 Linux CLI |

本次离线验证使用 Windows、`codex-cli 0.174.0-alpha.17`。安装发现、插件复制、MCP stdio 协议和合成日志测试通过，不等同于真实桌面点击、登录后的模型续接或任务完成验收。面板依赖宿主 `openai/message` 新聊天扩展；仅在宿主明确声明能力时启用创建按钮。无法恢复本机不存在的云端/远程记录，也不保证未来客户端日志格式兼容。

## 开发与验证

测试保存在源码仓库，Release 安装包不含测试；普通安装使用者不需要 Python。

```sh
# 在源码仓库 platforms/codex 目录
node --test tests/*.test.mjs
```

测试覆盖桌面回执、并发与防重复、本地日志筛选、面板状态机、MCP stdio、CLI 适配器和续接控制器；使用临时目录、合成日志和模拟子进程，不调用真实模型。打包、校验和完整验证命令见仓库根 README。

协议参考：[Agent Plugins manifest](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json)、[Codex App Server](https://developers.openai.com/codex/app-server)、[OpenAI plugins](https://developers.openai.com/plugins/build/plugins)。
