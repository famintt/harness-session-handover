/** Durable local recovery independent of the source Claude process. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DesktopStore, prepareDesktop, claimDesktop, markDesktopUncertain } from './desktop.mjs'
import { listClaudeChats, readClaudeChat, UUID } from './claude-history.mjs'
const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
function sourceKey(id) {
  if (!UUID.test(id ?? '')) throw new Error('无效的来源会话 ID')
  const h = createHash('sha256').update(id.toLowerCase()).digest('hex')
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`
}
function atomic(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`
  try { fs.writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true }); fs.renameSync(temp, file) }
  finally { try { fs.unlinkSync(temp) } catch (e) { if (e.code !== 'ENOENT') throw e } }
}
export function resolveClaudeExecutable(override) {
  const value = override || process.env.SESSION_HANDOFF_CLAUDE_EXE
  if (value) {
    if (!path.isAbsolute(value) || !fs.statSync(value).isFile()) throw new Error('Claude executable must be an existing absolute file')
    if (process.platform === 'win32' && !/\.exe$/i.test(value)) throw new Error('Windows 请指定原生 claude.exe')
    return value
  }
  if (process.platform !== 'win32') return 'claude'
  const found = spawnSync('where.exe', ['claude.exe'], { encoding: 'utf8', windowsHide: true, shell: false })
  const executable = found.stdout?.split(/\r?\n/).find(x => path.isAbsolute(x) && /\.exe$/i.test(x) && fs.existsSync(x))
  if (!executable) throw new Error('找不到 claude.exe；请安装 Claude Code，或设置 SESSION_HANDOFF_CLAUDE_EXE')
  return executable
}
export function terminalLaunchSpec(record, stateDir, { platform = process.platform, node = process.execPath } = {}) {
  if (platform !== 'win32') throw new Error('一键新开终端仅支持 Windows。交接文档已保存；请复制接手提示，在原项目的新聊天中继续。')
  const quote = value => "'" + String(value).replaceAll("'", "''") + "'"
  const code = `& ${quote(node)} ${quote(path.join(pluginRoot, 'bin/claude-terminal.mjs'))} --state-dir ${quote(stateDir)} --record ${quote(record.id)}`
  const inner = Buffer.from(code, 'utf16le').toString('base64')
  const outer = `Start-Process -FilePath 'powershell.exe' -WindowStyle Normal -ArgumentList @('-NoProfile','-NoExit','-EncodedCommand','${inner}')`
  return { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(outer, 'utf16le').toString('base64')], options: { cwd: record.cwd, windowsHide: true, shell: false, stdio: 'ignore' } }
}
export async function openClaudeTerminal(record, stateDir) {
  const spec = terminalLaunchSpec(record, stateDir)
  await new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, spec.options)
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`打开新终端失败（${code}）；请检查会话列表，不要重复启动`)))
  })
}
export function vscodeDraft(record, route) {
  const prompt = [
    record.token,
    `本聊天标题仅使用 ${record.token}；若宿主提供重命名工具，请设置该标题，不追加项目名或摘要。`,
    `原工作目录：${record.cwd}`,
    `交接文档：${record.summaryPath}`,
    `接手模型：${route.model ?? '未记录'}；原权限模式：${route.permissionMode ?? '未记录'}（供用户在界面核对；链接不应用这些设置）。`,
    '请读取上面的本地交接文档，遵循原工作目录适用的项目指令，保持原目标、用户限制和已作出的决定，继续尚未完成的工作。',
    '若当前打开的工作区与原目录不同，先提示用户切回原项目，暂不修改文件。',
    '本次已完成换聊天交接，不要再次创建聊天或重复交接；若原任务已完成，则报告结果并等待用户。',
  ].join('\n')
  const uri = 'vscode://anthropic.claude-code/open?' + new URLSearchParams({ prompt })
  // Keep Windows protocol invocation below conservative command/URL limits.
  if (uri.length > 7600) throw new Error('VS Code 接手链接过长。文档已保存；请在原项目的新聊天中手工粘贴接手提示。')
  return { prompt, uri }
}
export function vscodeLaunchSpec(record, { platform = process.platform } = {}) {
  const uri = vscodeDraft(record, record.route ?? {}).uri
  return { command: platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open', args: [uri], options: { cwd: record.cwd, windowsHide: true, shell: false, stdio: 'ignore' } }
}
export async function openVSCodeDraft(record) {
  const spec = vscodeLaunchSpec(record)
  // OS dispatch has no acknowledgement from Claude's webview and never auto-sends.
  await new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, spec.options)
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}
export async function openClaudeTarget(record, stateDir) {
  return record.targetSurface === 'vscode' ? openVSCodeDraft(record) : openClaudeTerminal(record, stateDir)
}
export class ClaudeRecovery {
  constructor({ claudeHome, stateDir, launcher = openClaudeTarget, executable } = {}) {
    this.claudeHome = claudeHome
    this.store = new DesktopStore(stateDir ?? path.join(os.homedir(), '.session-handoff', 'claude-recovery'))
    this.launcher = launcher
    this.executable = executable
  }
  async list() { return listClaudeChats({ claudeHome: this.claudeHome }) }
  index(sessionId) {
    try { return JSON.parse(fs.readFileSync(this.store.file(sourceKey(sessionId), 'source.json'), 'utf8')) }
    catch (e) { if (e.code === 'ENOENT') return { latest: null, attempt: null }; throw e }
  }
  async status(sessionId) {
    const index = this.index(sessionId)
    return { latest: index.latest ? this.store.read(index.latest) : null, attempt: index.attempt ? this.store.read(index.attempt) : null }
  }
  async save(sessionId, note = '') { return this.perform(sessionId, note, false, false) }
  async recover(sessionId, { note = '', stopped = false, target = 'terminal', model } = {}) { return this.perform(sessionId, note, true, stopped, target, model) }
  async perform(sessionId, note, launch, stopped, target = 'terminal', model) {
    if (!['vscode', 'terminal'].includes(target)) throw new Error('接手入口必须是 vscode 或 terminal')
    if (typeof note !== 'string' || note.length > 2000) throw new Error('备注最多 2000 字符')
    if (model !== undefined && (typeof model !== 'string' || !/^[^\s\x00-\x1f\x7f-][^\s\x00-\x1f\x7f]{0,1023}$/.test(model))) throw new Error('model 必须是完整模型 ID 或宿主支持的别名，不能包含参数或空白')
    const key = sourceKey(sessionId)
    return this.store.locked(key, async () => {
      const source = await readClaudeChat({ sessionId, claudeHome: this.claudeHome, note })
      const index = this.index(sessionId)
      const snapshot = await prepareDesktop(this.store, { summary: source.summary, cwd: source.cwd, sourceSessionId: source.id })
      index.latest = snapshot.id
      atomic(this.store.file(key, 'source.json'), index)
      if (!launch) return { launched: false, record: snapshot, source, previousAttempt: index.attempt }
      if (index.attempt) return { launched: false, duplicateBlocked: true, record: this.store.read(index.attempt), snapshot, source }
      if (!stopped) return { launched: false, needsStop: true, record: snapshot, source }
      const route = { model: model ?? source.model ?? undefined, permissionMode: source.permissionMode ?? (target === 'terminal' ? 'manual' : undefined) }
      const draft = target === 'vscode' ? vscodeDraft(snapshot, route) : null
      const executable = target === 'terminal' ? resolveClaudeExecutable(this.executable) : undefined
      // Reserve the target identity and source-level attempt before any process can start.
      const prepared = this.store.write({ ...snapshot, kind: 'claude-code-recovery', targetSurface: target, targetSessionId: target === 'terminal' ? randomUUID() : null, executable, route, terminalAttempted: false, ...(draft ? { vscodePrompt: draft.prompt } : {}) })
      await claimDesktop(this.store, prepared.id)
      index.attempt = prepared.id
      atomic(this.store.file(key, 'source.json'), index)
      try {
        await this.launcher(this.store.read(prepared.id), this.store.directory)
        if (target === 'vscode') this.store.write({ ...this.store.read(prepared.id), launchReceipt: 'vscode-draft-requested', launchRequestedAt: new Date().toISOString() })
        return { launched: true, draftOnly: target === 'vscode', record: this.store.read(prepared.id), source }
      } catch (error) {
        const current = this.store.read(prepared.id)
        if (current.phase === 'launching') await markDesktopUncertain(this.store, prepared.id, String(error.message).slice(0, 2000))
        return { launched: false, uncertain: true, record: this.store.read(prepared.id), source, error: error.message }
      }
    })
  }
}
