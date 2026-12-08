/** Read only selected routing fields. Never report credentials or change configuration. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const FAMILIES = ['OPUS', 'SONNET', 'HAIKU', 'FABLE']
const KEYS = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_AUTO_MODE_MODEL', ...FAMILIES.flatMap(f => [`ANTHROPIC_DEFAULT_${f}_MODEL`, `ANTHROPIC_DEFAULT_${f}_MODEL_NAME`])]
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null
const safe = value => text(value)?.replace(/(?:sk-|Bearer\s+)[A-Za-z0-9_.-]{8,}/gi, '[redacted]').slice(0, 256) ?? null

export function analyzeModelConfig({ settings = {}, env = {}, selectedModel } = {}) {
  const combined = { ...env, ...(object(settings.env) ? settings.env : {}) }
  const route = Object.fromEntries(KEYS.map(key => [key, safe(combined[key])]))
  const selected = safe(selectedModel) ?? route.ANTHROPIC_MODEL ?? safe(settings.model) ?? route.ANTHROPIC_DEFAULT_MODEL
  const family = selected?.toUpperCase()
  const dynamicAlias = /^(?:opusplan|best|default|inherit|(?:opus|sonnet|haiku|fable)\[1m\])$/i.test(selected ?? '')
  const actual = FAMILIES.includes(family) ? route[`ANTHROPIC_DEFAULT_${family}_MODEL`] : dynamicAlias ? null : selected
  const families = FAMILIES.map(name => ({ family: name.toLowerCase(), modelId: route[`ANTHROPIC_DEFAULT_${name}_MODEL`], displayName: route[`ANTHROPIC_DEFAULT_${name}_MODEL_NAME`] }))
  const findings = []
  for (const entry of families) {
    if (entry.displayName && entry.displayName !== entry.modelId) findings.push({ code: 'display-name-is-not-route', severity: 'info', family: entry.family, message: `${entry.family}: 显示名称与模型 ID 不同。_MODEL_NAME 只改标签；实际请求由 _MODEL 决定。若标签是你想使用的真实 ID，请核对提供商支持后修改对应 _MODEL；也可能只是正常的自定义标签。` })
    if (entry.modelId && /\s|^[\-]/.test(entry.modelId)) findings.push({ code: 'invalid-model-id', severity: 'warning', family: entry.family, message: `${entry.family}: 模型 ID 含空白或以连字符开头；请填写提供商接受的完整模型 ID。` })
  }
  const configuredClassifier = route.CLAUDE_CODE_AUTO_MODE_MODEL
  findings.push(configuredClassifier
    ? { code: 'classifier-explicit', severity: 'info', message: 'Auto 审批分类器有独立模型设置。组织策略或服务器设置可能覆盖该值；需确认提供商支持分类器请求及响应格式。诊断不会发送请求或改变审批规则。' }
    : { code: 'classifier-separate', severity: 'info', message: '未显式设置 CLAUDE_CODE_AUTO_MODE_MODEL。Auto 分类器可能使用 Sonnet 默认路由或宿主自己的选择，不一定使用主聊天模型。若需指定，先确认宿主版本和提供商支持，再在用户配置 env 中设置完整模型 ID；不需要关闭审批。' })
  if (selected && !actual) findings.push({ code: 'host-resolved-alias', severity: 'info', message: '所选别名需要由宿主、当前模式和提供商解析；显示标签不能代替该解析。' })
  return {
    selectedModel: selected, selectedModelId: actual ?? null, families,
    classifier: { explicitModelId: configuredClassifier, sonnetDefaultModelId: route.ANTHROPIC_DEFAULT_SONNET_MODEL, resolution: 'Host and organization policy may override these inputs.' },
    subagentModelId: route.CLAUDE_CODE_SUBAGENT_MODEL, findings,
    limits: '只读静态诊断，不代表已观察实际网络请求；不包含凭据、地址、权限规则或未列出的环境变量。未检查宿主会话覆盖、受管理策略与服务器配置。',
  }
}

export function diagnoseModelConfig({ claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), cwd, env = process.env, selectedModel } = {}) {
  const files = [path.join(path.resolve(claudeHome), 'settings.json')]
  if (cwd) files.push(path.join(path.resolve(cwd), '.claude', 'settings.json'), path.join(path.resolve(cwd), '.claude', 'settings.local.json'))
  let merged = {}, sources = [], warnings = []
  for (const file of files) {
    try {
      if (fs.statSync(file).size > 1024 * 1024) throw new Error('size')
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!object(value)) throw new Error('shape')
      // Pick only routing fields; never retain other settings in the diagnostic result.
      const picked = Object.fromEntries(KEYS.filter(key => typeof value.env?.[key] === 'string').map(key => [key, value.env[key]]))
      merged = { model: typeof value.model === 'string' ? value.model : merged.model, env: { ...merged.env, ...picked } }
      sources.push(file)
    } catch (error) {
      if (error.code !== 'ENOENT') warnings.push({ file, code: 'unreadable-settings', message: '无法读取配置（格式、大小或访问错误）；未输出原内容。' })
    }
  }
  return { ...analyzeModelConfig({ settings: merged, env, selectedModel }), sources, warnings }
}
