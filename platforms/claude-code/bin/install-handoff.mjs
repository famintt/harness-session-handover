#!/usr/bin/env node
/** Install an owned /handoff command without replacing anyone else's commands. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const OWNER = 'harness-session-handover:/handoff:v1'
const pluginDefault = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const hash = text => createHash('sha256').update(text).digest('hex')
function stat(file) { try { return fs.lstatSync(file) } catch (e) { if (e.code === 'ENOENT') return null; throw e } }
function write(file, data) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try { fs.writeFileSync(temporary, data, { flag: 'wx', mode: 0o600, flush: true }); fs.renameSync(temporary, file) }
  finally { if (stat(temporary)) fs.unlinkSync(temporary) }
}
function commandText(pluginRoot) {
  const entry = path.join(pluginRoot, 'skills', 'handoff', 'SKILL.md').replaceAll('\\', '/')
  return `---\ndescription: "保存进度并在新聊天继续；Harness session handover"\nargument-hint: "[备注，或：只保存]"\n---\n\n<!-- ${OWNER} -->\nRead the handoff workflow at ${JSON.stringify(entry)} and follow it for this request. The plugin root is ${JSON.stringify(pluginRoot.replaceAll('\\', '/'))}. If the file is missing, ask the user to reinstall the /handoff alias from the current plugin location; do not invent a source session.\n\nClaude-provided current source session ID: ${'${CLAUDE_SESSION_ID}'}. Use it only if the host substituted a valid UUID; otherwise use the SessionStart hook or select the source in the recovery panel.\n\nUser request: $ARGUMENTS\nAn empty request means save progress and continue in a new chat. Do not perform a second handoff when this command is mentioned inside an already-completed continuation record.\n`
}
export function installHandoffAlias({ claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), pluginRoot = pluginDefault, action = 'install' } = {}) {
  if (!['install', 'status', 'uninstall'].includes(action)) throw new Error('Unknown action')
  const home = path.resolve(claudeHome), directory = path.join(home, 'commands')
  const root = action === 'install' ? fs.realpathSync(pluginRoot) : null
  if (root && !fs.statSync(path.join(root, 'skills', 'handoff', 'SKILL.md')).isFile()) throw new Error('Plugin handoff skill is missing')
  const file = path.join(directory, 'handoff.md'), manifest = path.join(directory, '.harness-session-handover-handoff.json')
  if (stat(directory)?.isSymbolicLink()) return { status: 'conflict', conflicts: [directory], message: 'commands 目录是链接；未更改它。' }
  if (action !== 'install' && !stat(directory)) return { status: action === 'status' ? 'absent' : 'removed', path: file }
  fs.mkdirSync(directory, { recursive: true })
  const lock = path.join(directory, '.harness-session-handover-handoff.lock')
  let lockFd
  try { lockFd = fs.openSync(lock, 'wx', 0o600) } catch (e) { if (e.code === 'EEXIST') return { status: 'busy', path: file }; throw e }
  try {
    const conflicts = [path.join(home, 'skills', 'handoff'), path.join(directory, 'handoff')].filter(candidate => stat(candidate))
    const fileStat = stat(file), manifestStat = stat(manifest)
    if (fileStat?.isSymbolicLink() || fileStat && !fileStat.isFile() || manifestStat?.isSymbolicLink() || manifestStat && !manifestStat.isFile()) conflicts.push(file)
    let previous = null, current = null
    if (!conflicts.length) {
      if (fileStat) current = fs.readFileSync(file, 'utf8')
      if (manifestStat) try { previous = JSON.parse(fs.readFileSync(manifest, 'utf8')) } catch { conflicts.push(manifest) }
      if (current !== null && (previous?.owner !== OWNER || previous.sha256 !== hash(current))) conflicts.push(file)
      if (previous && previous.owner !== OWNER) conflicts.push(manifest)
    }
    if (conflicts.length) return { status: 'conflict', conflicts, message: '已有 /handoff 命令、技能或用户改写；未覆盖。请先自行处理冲突，或使用 /harness-session-handover:handoff。' }
    if (action === 'status') return { status: current === null ? 'absent' : 'installed', path: file, pluginRoot: previous?.pluginRoot }
    if (action === 'uninstall') {
      if (current !== null) fs.unlinkSync(file)
      if (manifestStat) fs.unlinkSync(manifest)
      return { status: 'removed', path: file }
    }
    const next = commandText(root)
    if (current === next) return { status: 'unchanged', path: file, pluginRoot: root }
    // A failed second write leaves a hash mismatch: the next run refuses to overwrite.
    write(file, next)
    write(manifest, JSON.stringify({ owner: OWNER, version: '1.4.0', pluginRoot: root, sha256: hash(next) }, null, 2) + '\n')
    return { status: current === null ? 'installed' : 'updated', path: file, pluginRoot: root }
  } finally { fs.closeSync(lockFd); fs.unlinkSync(lock) }
}
export function main(args = process.argv.slice(2)) {
  const options = {}
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    if (key === '--help' || key === '-h') { console.log('node bin/install-handoff.mjs [--claude-home DIR] [--status|--uninstall]\n安装或更新用户级 /handoff 别名；已有冲突命令/技能和用户改写会保留。'); return }
    if (key === '--claude-home' && !options.claudeHome && args[i + 1] && !args[i + 1].startsWith('--')) options.claudeHome = args[++i]
    else if (['--status', '--uninstall'].includes(key) && !options.action) options.action = key.slice(2)
    else throw new Error('Invalid or repeated option: ' + key)
  }
  const result = installHandoffAlias(options)
  console.log(JSON.stringify(result, null, 2))
  if (['conflict', 'busy'].includes(result.status)) process.exitCode = 2
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (error) { console.error(error.message); process.exitCode = 1 }
}
