# Harness session handover · 会话交接

把当前任务的目标、已完成进度和下一步保存下来，在新聊天继续。支持 **Codex、Claude Code 和 DeepSeek Harness**；旧模型无响应时，可以直接从已保存的本地聊天记录准备交接。

[下载 v1.4.0](https://github.com/famintt/harness-session-handover/releases/tag/v1.4.0) · [更新记录](CHANGELOG.md) · [维护与发布](docs/RELEASING.md) · [MIT 许可证](LICENSE)

## 先选你的平台

| 平台 | 推荐入口 | 安装文件 | 详细说明 |
| --- | --- | --- | --- |
| Codex 桌面 | “Harness session handover”面板；也可说“交接继续” | `harness-session-handover-codex-1.4.0.zip` | [Codex README](platforms/codex/README.md) |
| Claude Code / VS Code Claude 扩展 | `/handoff` 短命令；独立本地恢复面板 | `harness-session-handover-claude-code-1.4.0.zip` | [Claude Code README](platforms/claude-code/README.md) |
| DeepSeek Harness | 聊天输入区的“交接”按钮 | `harness-session-handover-dsh-1.4.0.tgz` | [DSH README](platforms/dsh/README.md) |

运行需要 **Node.js 22.x（≥22.19）或 ≥24**。插件没有第三方运行时依赖，不需要 `npm install`。Python 只用于维护者打包，普通用户无需安装。

请从 Release 的 **Assets** 下载对应平台包。GitHub 自动生成的 **Source code** 压缩包包含整个源码仓库，需要按 `platforms/` 选择平台，不能当作单个平台安装包。

## Codex：桌面交接与 CLI 技能

支持插件管理的 Codex CLI 可以直接添加本仓库：

```bash
codex plugin marketplace add famintt/harness-session-handover --ref v1.4.0
codex plugin add harness-session-handover@harness-session-handover
```

这是 Codex 的 `plugin add` 命令。安装完成后，在 Codex 插件设置中确认“Harness session handover”启用，并新建聊天或重新加载客户端。如果安装位置与桌面端使用的 `CODEX_HOME` 不同，需要在桌面实际使用的环境中安装。

也可以下载 Codex ZIP，解压到固定目录，在支持本地市场的客户端添加解压后的 `harness-session-handover/` 目录。详见[离线安装与版本限制](platforms/codex/README.md)。桌面插件入口及面板能力取决于宿主版本；没有 `plugin` 子命令的旧客户端无法执行上面的命令。

**聊天还能响应时**，桌面端可以说“交接继续”。Codex 官方 CLI 使用技能入口 `$handoff`（也可通过 `/skills` 选择）；官方 CLI 不支持插件注册裸 `/handoff`，因此不伪造该命令。

```text
$handoff
```

桌面自然语言入口：

```text
交接继续
```

助手会保存进度，并通过可用的桌面原生工具创建和打开新聊天。只想保存时：

```text
只保存进度，不开新聊天
```

**旧模型已经无响应时**，打开“Harness session handover”面板，核对或选择未归档的来源聊天，填写可选备注，再点“交接并新开聊天”。此入口直接读取本地记录，不要求旧模型先回复。面板也有“仅保存交接”；宿主不支持创建新聊天时，仍可保存文档。

## Claude Code：独立恢复面板

1. 下载 Claude ZIP 并解压，进入其中的 `harness-session-handover/`。
2. Windows 双击 `open-handoff-panel.cmd`；其他方式可在该目录执行：

```bash
node bin/claude-recover.mjs panel --open
```

3. 保持服务终端运行，在本机浏览器中选择来源聊天并核对工作目录。
4. 在 VS Code 打开原项目，停止旧 Claude 运行，在面板勾选确认后点击交接。
5. 新聊天会预填接手提示。**检查目录、模型和权限后，手动点击发送。**

独立面板不要求先安装本插件的技能，也不要求单独安装 Claude CLI。它是本地浏览器页面，不是 VSIX 扩展。若链接未能打开正确窗口，可在面板复制接手提示，在原项目手工新建聊天继续。自动打开独立交互终端的另一条路线仅实现 Windows，并要求原生 Claude CLI。

要在 Claude Code 和 VS Code 的 Claude 聊天中使用 `/handoff`，先安装插件：

```bash
claude plugin marketplace add famintt/harness-session-handover
claude plugin install harness-session-handover@harness-session-handover --scope user
```

Claude 插件原生命令带命名空间。安装后在已安装的 Claude 插件根目录运行以下跨平台命令，即可添加用户级短别名：

```bash
node bin/install-handoff.mjs
```

然后新建或重新打开 Claude 聊天，输入 `/handoff`；只保存可输入 `/handoff 只保存进度，不开新聊天`。安装器遵循 `CLAUDE_CONFIG_DIR`，也支持 `--claude-home DIR`。遇到已有同名用户命令或技能会停止并保留原文件；升级时只更新本插件管理且未被用户改写的别名。完整插件命令继续兼容。

也支持解压目录作为离线市场。两种市场名称和完整步骤见 [Claude Code README](platforms/claude-code/README.md)。

## DeepSeek Harness：工具栏交接

1. 下载 `harness-session-handover-dsh-1.4.0.tgz`，通过 DSH 的本地插件安装入口安装。
2. 结束正在执行的工作后，完全退出并重开 DSH，让后台与前端一起加载。
3. 打开来源聊天，在输入区点击“交接”，选择“仅保存交接”或“交接并新开聊天”。后者会先保存，再停止旧运行，确认停止后准备最新摘要并创建接手聊天。
4. 也可在 DSH 桌面/CLI 输入 `/handoff` 直接执行交接；只保存则使用 `/handoff save`。

兼容接口范围保持 **`>=0.2.2-rc.5 <0.2.3-0`**，没有把未验证的宿主版本列为支持。已有 Xinchi 自动策略继续保留：全新状态默认开启，仅作用于 `xinchi` provider，升级沿用保存的开关；只想手动交接可在面板关闭。它根据指定 provider 的本地请求估计触发，不代表所有模型的通用额度。其他 provider 可以手动交接。配置、开关和状态目录见 [DSH README](platforms/dsh/README.md)。

## 命令和交接标题

| 环境 | 交接入口 |
| --- | --- |
| Codex 桌面 | “交接继续”、交接面板或 `handoff` 技能 |
| Codex 官方 CLI | `$handoff`，或 `/skills` 中选择 `handoff` |
| Claude Code CLI / VS Code | 安装短别名后 `/handoff` |
| DeepSeek Harness 桌面 / CLI | `/handoff`；`/handoff save` 只保存 |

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
Get-FileHash -Algorithm SHA256 ./harness-session-handover-codex-1.4.0.zip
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
