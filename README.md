# Harness session handover · 会话交接

把当前任务的目标、已完成进度和下一步保存下来，在新聊天继续。支持 **Codex、Claude Code 和 DeepSeek Harness**；旧模型无响应时，可以直接从已保存的本地聊天记录准备交接。

[下载 v1.5.1](https://github.com/famintt/harness-session-handover/releases/tag/v1.5.1) · [发布说明](docs/releases/v1.5.1.md) · [更新记录](CHANGELOG.md) · [维护与发布](docs/RELEASING.md) · [MIT 许可证](LICENSE)

## 先选你的平台

| 平台 | 推荐入口 | 安装文件 | 详细说明 |
| --- | --- | --- | --- |
| Codex 桌面 / CLI | 新聊天使用 `$handoff` 选择未归档来源 | `harness-session-handover-codex-1.5.1.zip` | [Codex README](platforms/codex/README.md) |
| Claude Code / VS Code Claude 扩展 | `/handoff` 编号列表与独立本地恢复面板 | `harness-session-handover-claude-code-1.5.1.zip` | [Claude Code README](platforms/claude-code/README.md) |
| DeepSeek Harness | 新聊天输入 `/handoff`，按编号接手 | `harness-session-handover-dsh-1.5.1.tgz` | [DSH README](platforms/dsh/README.md) |

运行需要 **Node.js 22.x（≥22.19）或 ≥24**。插件没有第三方运行时依赖，不需要 `npm install`。Python 只用于维护者打包，普通用户无需安装。

从 [v1.5.1 Release](https://github.com/famintt/harness-session-handover/releases/tag/v1.5.1) 的 **Assets** 下载对应平台的安装包和 `SHA256SUMS.txt`。GitHub 自动生成的 **Source code** 压缩包包含整个源码仓库，手动安装时需要在 `platforms/` 下选择对应平台。

## Codex：桌面交接与 CLI 技能

支持插件管理的 Codex CLI 可以使用以下命令安装 `v1.5.1`。

```bash
codex plugin marketplace add famintt/harness-session-handover --ref v1.5.1
codex plugin add harness-session-handover@harness-session-handover
```

这是 Codex 的 `plugin add` 命令。安装完成后，在 Codex 插件设置中确认“Harness session handover”启用，并新建聊天或重新加载客户端。如果安装位置与桌面端使用的 `CODEX_HOME` 不同，需要在桌面实际使用的环境中安装。

也可以下载 Codex ZIP，解压到固定目录，在支持本地市场的客户端添加解压后的 `harness-session-handover/` 目录。详见[离线安装与版本限制](platforms/codex/README.md)。桌面插件入口及面板能力取决于宿主版本；没有 `plugin` 子命令的旧客户端无法执行上面的命令。

**在新聊天中**使用技能入口 `$handoff`（也可通过 `/skills` 选择），列出全部可读取的未归档聊天及序号，再告诉助手“继续第 3 个”。选择固定绑定这次列表中的来源，助手读取旧记录并在当前聊天继续；旧模型无需回应。Codex 官方 CLI 不支持插件注册裸 `/handoff`，因此保留官方 `$handoff` 入口。

```text
$handoff
```

仍要从能够响应的旧聊天保存进度并新开聊天时，明确说：

```text
保存进度，并换个新聊天继续
```

助手会保存进度，并通过可用的桌面原生工具创建和打开新聊天。只想保存时：

```text
只保存进度，不开新聊天
```

**旧模型已经无响应时**，打开“Harness session handover”面板，核对或选择未归档的来源聊天，填写可选备注，再点“交接并新开聊天”。此入口直接读取本地记录，不要求旧模型先回复。面板也有“仅保存交接”；宿主不支持创建新聊天时，仍可保存文档。

## Claude Code：在新聊天选择旧会话

安装插件并加载新版后，在 **新聊天** 输入：

```text
/handoff
```

本地命令列出所有可读取的未归档主会话，每项带序号。输入 `/handoff 3`，或告诉当前模型“继续第 3 个”，即可读取对应旧记录并在当前聊天接手。列表与摘要由本地代码生成，不请求旧模型；接手后不会再创建第二个聊天或重复交接。

若 Claude 宿主禁止命令处理过程中直接提交消息，插件会把所选摘要留在当前聊天上下文，提示发送一句“继续”；新模型收到后开始工作。也可直接用“继续第 3 个”选择，省去额外的 `/handoff 3`。

编号绑定当次列表的固定会话 ID，选择时再次核对归档状态。Claude 原生归档和 VS Code 隐藏的会话均会过滤；不默认选择当前聊天或最近聊天。

可按 [Claude Code 离线安装说明](platforms/claude-code/README.md#安装原生命令) 加载 ZIP 包，也可以使用以下命令从 GitHub 添加插件市场并安装。

```bash
claude plugin marketplace add famintt/harness-session-handover
claude plugin install harness-session-handover@harness-session-handover --scope user
```

从新插件实际安装目录运行 `node bin/install-handoff.mjs`，检查冲突并移除本插件曾安装且未改写的旧文本别名，使原生 `/handoff` 生效。用户自有命令会保留。然后重载 VS Code 或重新打开 CLI。聊天内原生命令需要宿主支持插件 modules 与命令注册；[Claude Code README](platforms/claude-code/README.md) 说明兼容边界与离线安装。

如果整个宿主无法操作，可从插件目录运行 `node bin/open-handoff-panel.mjs`，打开独立来源选择面板。面板还提供仅保存、VS Code 新聊天草稿和 Windows 独立终端；VS Code 草稿需要核对后手动发送。

## DeepSeek Harness：新聊天选择来源

1. 通过 DSH 的本地插件安装入口安装 `harness-session-handover-dsh-1.5.1.tgz`。
2. 结束正在执行的工作后，完全退出并重开 DSH，让后台与前端一起加载。
3. 新建接手聊天，输入 `/handoff` 查看所有未归档来源及编号；输入 `/handoff 3`，将所选旧记录载入当前聊天继续。
4. 可告诉当前模型“继续第 3 个”，通过交接工具读取固定编号来源。列表和读取旧记录均不要求旧模型回应。
5. 从旧聊天主动保存或另开接手聊天的入口仍保留：`/handoff save`、`/handoff recover`，以及输入区“交接”按钮。

支持 DSH `>=0.2.2-rc.5 <0.2.3-0` 和 `0.3.0-rc.2`。如果此前停用了插件，更新后请在插件管理中重新启用。Xinchi 自动策略在全新状态下默认开启，仅作用于 `xinchi` provider，升级沿用保存的开关。只想手动交接可在面板关闭。它根据指定 provider 的本地请求估计触发，不代表所有模型的通用额度。其他 provider 可以手动交接。配置、开关和状态目录见 [DSH README](platforms/dsh/README.md)。

## 命令和交接标题

| 环境 | 交接入口 |
| --- | --- |
| Codex 桌面 | 新聊天使用 `handoff` 技能，按编号在当前聊天接手 |
| Codex 官方 CLI | 新聊天使用 `$handoff`，或 `/skills` 中选择 `handoff` |
| Claude Code CLI / VS Code | 原生 `/handoff` 列表，`/handoff N` 接手 |
| DeepSeek Harness 桌面 / CLI | `/handoff` 列表，`/handoff N` 接手；`/handoff save` 只保存 |

新交接使用简短标题 `handoff-<12位标识>`，不再添加“继续先前工作的交接记录：”前缀。Codex 桌面原生聊天工具和 DSH 使用宿主命名接口；CLI 在宿主支持时显式命名。Codex 面板的新聊天消息接口和 Claude VS Code 的打开链接没有已验证的标题参数，因此接手提示首行使用相同短标题，并在宿主提供重命名工具时请求设置；这些入口的最终自动标题仍由宿主决定。

## 模型配置排查

插件保留来源实际模型 ID，不根据界面标签猜测可用模型，也不会自动修改全局模型或审批规则。Claude 的模型 ID、界面显示名称和自动审批模型是三个不同设置；界面显示正确名称不能证明请求 ID 正确。

在 Claude 插件根目录运行：

```bash
node bin/claude-recover.mjs diagnose
```

诊断只读取模型相关配置，区分实际路由、标签与审批模型，给出适用于自定义网关的检查建议。它不请求模型、不输出凭据，也不能代替提供方验证真实可用模型。需要覆盖来源旧记录的模型时，使用恢复命令的显式 `--model MODEL_ID`，详细参数及 VS Code 的手动选择边界见平台 README。

## 交接会保存什么

交接内容包含原始目标、最近用户要求、助手进度、原工作目录、可用的已有摘要、有限工具结果与下一步说明。恢复面板生成的是本地规则摘取，摘要最多 20,000 字符；聊天中的技能可以根据当前上下文整理更有针对性的摘要。

- 来源聊天和原日志保留，不改写全局模型或认证配置。
- 先保存文档，再尝试打开目标；启动尝试持久化，双击和重启不会自动重试创建。
- “已请求新聊天”或“已打开草稿”只说明请求阶段完成，不表示接手任务已经完成。
- 图片、附件内容、未落盘信息和部分早期细节可能缺失；摘要保留原记录位置供核对。
- 常见密钥形式会隐藏处理，但规则无法识别所有敏感内容。摘要应按项目资料保存在本机，不要把自己的恢复记录提交到公共仓库。
- 本地服务负责准备交接；发送接手提示后，内容由目标宿主及其配置的模型处理。

## 常见问题

**没有面板或技能入口？** 确认安装了正确平台包、插件启用、Node 可被宿主找到，并在结束运行后重新加载应用。Codex 面板还需要宿主支持对应插件 UI；Claude ZIP 需要运行独立面板启动入口。

**找不到来源聊天？** 本地恢复只能读取当前执行环境可访问的记录。云端聊天、WSL、SSH 或其他主机的记录需要在对应环境处理；不要把“最近聊天”当作已确认的来源。

**点击后没有出现新聊天？** 先查看面板回执，再检查已有聊天或窗口。创建结果不明时，插件会保留尝试记录防止重复，不能靠反复点击强制再开。可以继续保存最新摘要，复制提示手工接续。

**如何升级或卸载？** 参见各平台 README。插件安装文件与交接状态分别保存；卸载插件不会自动删除项目交接文档。旧 DSH 包名 `@local/dsh-session-handoff` 保留以支持升级，发布在 GitHub Release，没有发布到 npm。

**如何校验下载？** 同时下载 `SHA256SUMS.txt`，比较对应文件的 SHA-256。PowerShell 示例：

```powershell
Get-FileHash -Algorithm SHA256 ./harness-session-handover-codex-1.5.1.zip
```

Linux 可在下载目录执行 `sha256sum -c SHA256SUMS.txt`；需要先下载校验表中列出的三个安装包。

## 源码与验证

```text
.agents/plugins/marketplace.json  Codex 仓库市场
.claude-plugin/marketplace.json  Claude Code 仓库市场
platforms/codex/                 Codex 插件、面板、技能、CLI 和测试
platforms/claude-code/           Claude 插件、恢复面板、CLI 和测试
platforms/dsh/                   DSH 插件与测试
scripts/                        检查、测试和发行打包
docs/                           维护与版本发布说明
```

开发需要 Node 以及 Python 3.10+，在仓库根目录运行：

```bash
npm run check
npm test
npm run build
npm run verify:release
```

发行文件输出到 `dist/`，脚本逐项核对压缩包与源码并生成校验表。CI 覆盖 Windows/Linux 和 Node 22.19/24，版本标签通过验证后自动发布 Release。详见[维护与发布](docs/RELEASING.md)。

测试使用合成记录和模拟宿主/子进程，不向真实模型发送请求。自动化通过不等同于所有宿主的真实交接流程验收。本项目是独立的社区插件；GitHub 发布不代表已进入 OpenAI 或 Claude 官方插件目录。
