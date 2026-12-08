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
  const source = fs.readFileSync(path.join(pluginRoot, 'skills', 'handoff-legacy', 'SKILL.md'), 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  const frontmatter = /^---\n[\s\S]*?\n---(?:\n|$)/.exec(source)
  if (source.startsWith('---\n') && !frontmatter) throw new Error('Plugin handoff skill frontmatter is incomplete')
  const workflow = (frontmatter ? source.slice(frontmatter[0].length) : source).trim()
  if (!workflow) throw new Error('Plugin handoff skill has no workflow')
  return `---\ndescription: "列出聊天并按编号接手（旧宿主模型兼容入口）；Harness session handover"\nargument-hint: "[序号 | panel | 只保存]"\n---\n\n<!-- ${OWNER} -->\nThis is the legacy model-assisted fallback. The complete handoff workflow is included below; follow it directly without a separate read of SKILL.md. The plugin root is ${JSON.stringify(pluginRoot.replaceAll('\\', '/'))}. Resolve the workflow's bin/ and launcher paths from this root.\n\nClaude-provided current chat ID: ${'${CLAUDE_SESSION_ID}'}. Use it only if the host substituted a valid UUID. For choosing a previous chat, this is the receiving target ID, never an automatically selected source. Otherwise obtain the current ID from the SessionStart hook, or use the recovery panel.\n\nUser request: $ARGUMENTS\nAn empty request means list unarchived local conversations for an explicit numbered choice.\n\n${workflow}\n`
}
export function installHandoffAlias({ claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), pluginRoot = pluginDefault, action = 'native' } = {}) {
  if (!['native', 'install', 'status', 'uninstall'].includes(action)) throw new Error('Unknown action')
  const home = path.resolve(claudeHome), directory = path.join(home, 'commands')
  const root = action === 'install' ? fs.realpathSync(pluginRoot) : null
  if (root && !fs.statSync(path.join(root, 'skills', 'handoff-legacy', 'SKILL.md')).isFile()) throw new Error('Plugin handoff skill is missing')
  const file = path.join(directory, 'handoff.md'), manifest = path.join(directory, '.harness-session-handover-handoff.json')
  if (stat(directory)?.isSymbolicLink()) return { status: 'conflict', conflicts: [directory], message: 'commands 目录是链接；未更改它。' }
  if (action === 'native' && stat(path.join(home, 'skills', 'handoff'))) return { status: 'conflict', conflicts: [path.join(home, 'skills', 'handoff')], message: '已有用户级 /handoff 技能；未更改。请先自行处理同名冲突。' }
  if (action !== 'install' && !stat(directory)) return { status: action === 'native' ? 'native-ready' : action === 'status' ? 'absent' : 'removed', path: file }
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
    if (conflicts.length) return { status: 'conflict', conflicts, message: '已有 /handoff 命令、技能或用户改写；未覆盖。请先自行处理冲突，或使用 /harness-session-handover:handoff-legacy。' }
    if (action === 'status') return { status: current === null ? 'absent' : 'installed', path: file, pluginRoot: previous?.pluginRoot }
    if (action === 'uninstall' || action === 'native') {
      if (current !== null) fs.unlinkSync(file)
      if (manifestStat) fs.unlinkSync(manifest)
      return { status: action === 'native' ? 'native-ready' : 'removed', path: file }
    }
    const next = commandText(root)
    if (current === next) return { status: 'unchanged', path: file, pluginRoot: root }
    // A failed second write leaves a hash mismatch: the next run refuses to overwrite.
    write(file, next)
    write(manifest, JSON.stringify({ owner: OWNER, version: '1.5.0', pluginRoot: root, sha256: hash(next) }, null, 2) + '\n')
    return { status: current === null ? 'installed' : 'updated', path: file, pluginRoot: root }
  } finally { fs.closeSync(lockFd); fs.unlinkSync(lock) }
}
export function main(args = process.argv.slice(2)) {
  const options = {}
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    if (key === '--help' || key === '-h') { console.log('node bin/install-handoff.mjs [--claude-home DIR] [--native|--legacy-alias|--status|--uninstall]\n默认迁移到原生 /handoff：只移除本插件拥有且未改写的旧别名；重新打开已启用插件的聊天后生效。\n旧宿主可用 --legacy-alias 安装依赖模型的兼容别名。已有冲突命令/技能和用户改写会保留。'); return }
    if (key === '--claude-home' && !options.claudeHome && args[i + 1] && !args[i + 1].startsWith('--')) options.claudeHome = args[++i]
    else if (['--native', '--legacy-alias', '--status', '--uninstall'].includes(key) && !options.action) options.action = key === '--legacy-alias' ? 'install' : key.slice(2)
    else throw new Error('Invalid or repeated option: ' + key)
  }
  const result = installHandoffAlias(options)
  console.log(JSON.stringify(result, null, 2))
  if (['conflict', 'busy'].includes(result.status)) process.exitCode = 2
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (error) { console.error(error.message); process.exitCode = 1 }
}
