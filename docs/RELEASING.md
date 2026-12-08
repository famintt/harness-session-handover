# 维护与发布

仓库里的三个平台目录自包含，可单独安装。相同名称的 `shared/` 文件来自历史交付，部分平台已独立演进；修改共有行为时需检查三个副本，分别运行回归测试。

## 本地验证

运行环境需要 Node `^22.19.0 || >=24.0.0`；发行打包额外需要 Python 3.10+。没有第三方运行时或构建依赖，无需执行 `npm install`。

```bash
npm run check
npm test
npm run build
npm run verify:release
```

只验证某个平台时：

```bash
node scripts/test.mjs codex
node scripts/test.mjs claude-code
node scripts/test.mjs dsh
```

测试通过临时目录、合成日志和模拟进程覆盖状态保存、并发、防重复启动、摘要边界、宿主协议与面板逻辑。它们不调用真实模型，不等同于真实桌面端到端验收。

`scripts/build_release.py` 从平台目录生成发行文件，排除测试、工作文件及缓存，加入根目录的 `LICENSE` 和 `CHANGELOG.md`。ZIP 顶层均为 `harness-session-handover/`；DSH TGZ 顶层为 `package/`。脚本固定文件顺序、权限及时间戳，打包后将每一项内容与源码逐字节比较，再验证 SHA-256。相同 Python/zlib 环境和输入应产生相同字节；跨压缩库版本可产生不同压缩字节。可通过 `SOURCE_DATE_EPOCH` 指定构建时间戳。

## 发布新版本

1. 在 `package.json`、平台清单、市场清单和 UI/服务版本中同步版本号，更新文档中的下载名称及示例。
2. 更新 `CHANGELOG.md`，写好 `docs/releases/vX.Y.Z.md`。
3. 运行上述本地验证，提交并推送到 `main`，等待 CI 通过。
4. 创建并推送对应标签：

```bash
git tag -a vX.Y.Z -m "Harness session handover vX.Y.Z"
git push origin vX.Y.Z
```

GitHub Actions 会在 Windows/Linux、Node 22.19/24 上检查并测试，然后打包，发布三个平台安装包和 `SHA256SUMS.txt`。标签必须与根 `package.json` 版本一致，且对应发布说明必须存在。流水线发布的是 GitHub Release，不会发布 npm 包或向官方插件目录提交申请。

若发布步骤失败，先查看失败原因及是否已有 Release；避免覆盖已经发布的版本资产。已经公开的版本出现问题时，修复后发布新版本。
