/** Read verified local Claude Code transcripts; ignores sidechains/subagents. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RecoveryText, textOf, scrub, shorten } from './recovery-text.mjs'
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function rootDir(value) { return path.resolve(value ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude')) }
function inside(root, file) { const rel = path.relative(root, file); return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) }
export async function* readJsonLines(file, warning) {
  let pending = Buffer.alloc(0), oversized = false
  const decode = bytes => { try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '')) } catch { warning?.('malformed'); return null } }
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 65536 })) {
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset), end = newline < 0 ? chunk.length : newline
      const part = chunk.subarray(offset, end)
      if (!oversized) {
        if (pending.length + part.length > 2 * 1024 * 1024) { pending = Buffer.alloc(0); oversized = true; warning?.('oversized') }
        else if (part.length) pending = Buffer.concat([pending, part])
      }
      if (newline < 0) break
      if (!oversized && pending.length) { const row = decode(pending); if (row) yield row }
      pending = Buffer.alloc(0); oversized = false; offset = newline + 1
    }
  }
  if (!oversized && pending.length) { const row = decode(pending); if (row) yield row }
}
async function files(home, selectedId) {
  let root, directories
  // Resolve the configured root with the same API used for descendants. On
  // Windows, a short path or junction may otherwise differ from their realpath.
  try {
    root = await fs.promises.realpath(path.join(rootDir(home), 'projects'))
    directories = await fs.promises.readdir(root, { withFileTypes: true })
  } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  const result = []
  for (const directory of directories) {
    if (!directory.isDirectory() || directory.isSymbolicLink()) continue
    const folder = await fs.promises.realpath(path.join(root, directory.name))
    if (!inside(root, folder)) continue
    for (const entry of await fs.promises.readdir(folder, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.jsonl') || !UUID.test(entry.name.slice(0, -6))) continue
      const sessionId = entry.name.slice(0, -6).toLowerCase()
      if (selectedId && sessionId !== selectedId) continue
      const file = await fs.promises.realpath(path.join(folder, entry.name))
      if (!inside(root, file)) continue
      result.push({ id: sessionId, file, modified: (await fs.promises.stat(file)).mtimeMs })
    }
  }
  return result.sort((a, b) => b.modified - a.modified || a.id.localeCompare(b.id) || a.file.localeCompare(b.file))
}

// Verified against Claude Code 2.1.339: native archives are per-session
// archived.json files, whereas the VS Code extension uses hiddenSessionIds in
// its globalState. Neither transcript mtime nor a deleted session index means
// that a chat has been archived.
function defaultVscodeStoragePaths() {
  const homes = []
  if (process.env.VSCODE_PORTABLE) homes.push(path.join(process.env.VSCODE_PORTABLE, 'user-data'))
  const config = process.platform === 'win32'
    ? (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
      : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'))
  for (const product of ['Code', 'Code - Insiders']) homes.push(path.join(config, product))
  return [...new Set(homes.map(home => path.join(home, 'User', 'globalStorage', 'state.vscdb')))]
}
async function vscodeArchives(storagePaths) {
  const archived = new Set()
  for (const file of storagePaths) {
    try { await fs.promises.access(file) } catch (error) {
      if (error.code === 'ENOENT') continue
      throw new Error('无法读取 VS Code 归档状态；请检查本地状态数据库的访问权限', { cause: error })
    }
    let db
    try {
      const { DatabaseSync } = await import('node:sqlite')
      db = new DatabaseSync(file, { readOnly: true })
      for (const row of db.prepare("SELECT value FROM ItemTable WHERE lower(key) = 'anthropic.claude-code'").all()) {
        const value = row.value instanceof Uint8Array ? new TextDecoder('utf-8', { fatal: true }).decode(row.value) : row.value
        const state = JSON.parse(value)
        if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('Invalid extension state')
        if (state.hiddenSessionIds === undefined) continue
        if (!Array.isArray(state.hiddenSessionIds) || state.hiddenSessionIds.some(id => typeof id !== 'string')) throw new Error('Invalid archived session IDs')
        // The editor can also retain non-local identifiers; only local UUIDs
        // can match the verified transcripts in this reader.
        for (const id of state.hiddenSessionIds) if (UUID.test(id)) archived.add(id.toLowerCase())
      }
    } catch (error) {
      throw new Error('无法确认 VS Code 已归档聊天，已停止列出会话；请检查本地状态数据库', { cause: error })
    } finally { db?.close() }
  }
  return archived
}
async function archiveRecord(candidate) {
  const folder = path.dirname(candidate.file), sessionFolder = path.join(folder, path.basename(candidate.file, '.jsonl'))
  const file = path.join(sessionFolder, 'archived.json')
  let handle
  try {
    if ((await fs.promises.lstat(sessionFolder)).isSymbolicLink()) return null
    if (!inside(folder, await fs.promises.realpath(sessionFolder))) return null
    const stat = await fs.promises.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null
    if (!inside(sessionFolder, await fs.promises.realpath(file))) return null
    handle = await fs.promises.open(file, 'r')
    const bytes = Buffer.alloc(4097), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead > 4096) return null
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)))
    if (typeof value?.archived !== 'boolean' || typeof value.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value.at)) return null
    const at = Date.parse(value.at), calendar = Date.parse(value.at.slice(0, 10) + 'T00:00:00Z')
    return Number.isFinite(at) && Number.isFinite(calendar) && new Date(calendar).toISOString().slice(0, 10) === value.at.slice(0, 10) ? { archived: value.archived, at } : null
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null
    throw error
  } finally { await handle?.close() }
}
function pastedText(value) {
  // The host's stored-prompt title classifier unwraps the persisted paste form.
  return value.replace(/\n{0,2}<pasted_content id="([0-9a-f]{4})">\n([\s\S]*?)\n<\/pasted_content id="\1">\n{0,2}/g, '$2')
}
function activityTimestamp(row) {
  if (!row || typeof row !== 'object' || typeof row.timestamp !== 'string') return null
  let content, origin
  const falseOrAbsent = (object, names) => names.every(name => object[name] === undefined || object[name] === false)
  if (!falseOrAbsent(row, ['isCompactSummary', 'isSidechain', 'isVirtual', 'isVisibleInTranscriptOnly', 'isMeta', 'textNotTyped', 'handedOff', 'queueSkipAttachments'])) return null
  if (['persist', 'wakeupSource', 'scheduledTaskId'].some(key => row[key] !== undefined)) return null
  if (row.toolUseResult !== undefined && row.toolUseResult !== null) return null
  if (row.turnOrigin !== undefined && row.turnOrigin !== 'human') return null
  if (row.origin !== undefined && row.origin?.kind !== 'human') return null
  if (row.type === 'user') {
    if (!row.message || typeof row.message !== 'object') return null
    if (row.promptSource !== undefined && typeof row.promptSource !== 'string') return null
    content = row.message.content; origin = row.origin
  } else if (row.type === 'attachment' && row.attachment?.type === 'queued_command') {
    if (!falseOrAbsent(row.attachment, ['isMeta'])) return null
    if (row.attachment.commandMode !== undefined && !['prompt', 'bash'].includes(row.attachment.commandMode)) return null
    content = row.attachment.prompt; origin = row.attachment.origin === undefined ? row.origin : row.attachment.origin
  } else return null
  if (origin !== undefined && origin?.kind !== 'human') return null
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }]
    : Array.isArray(content) && content.every(block => block && typeof block === 'object' && typeof block.type === 'string') ? content : []
  if (blocks.some(block => block.type === 'tool_result')) return null
  const texts = blocks.map(block => typeof block.text === 'string' ? block.text.trimStart() : '')
  const typed = origin !== undefined
    ? texts.some(value => value !== '') && !texts.some(value => value.startsWith('<command-name>'))
    : texts.some(value => value.startsWith('<command-message>')) || blocks.some(block => {
      if (block.type !== 'text' || typeof block.text !== 'string') return false
      const value = pastedText(block.text).replaceAll('\n', ' ').trim()
      if (!value || /<command-name>(.*?)<\/command-name>/.test(value)) return false
      return /<bash-input>([\s\S]*?)<\/bash-input>/.test(value) || !/^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/.test(value)
    })
  if (!typed && !blocks.some(block => block.type === 'image' || block.type === 'document')) return null
  const timestamp = Date.parse(row.timestamp)
  return Number.isFinite(timestamp) ? timestamp : null
}
function queuedPrompt(row) {
  if (row.attachment.commandMode === 'bash' || activityTimestamp(row) === null) return ''
  const text = textOf(row.attachment.prompt).trim()
  return /^<(?:command-name|command-message|bash-input|local-command-stdout|system-reminder)[\s>]/.test(text) ? '' : text
}
async function nativeArchived(candidate) {
  const record = await archiveRecord(candidate)
  if (!record?.archived) return false
  // Match the host's head/tail scan; tool output and assistant writes alone do
  // not reactivate archived sessions. Reading stays bounded for large logs.
  const handle = await fs.promises.open(candidate.file, 'r')
  try {
    const { size } = await handle.stat(), offsets = size > 65536 ? [0, size - 65536] : [0]
    for (const offset of offsets) {
      const bytes = Buffer.alloc(65536), { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
      for (const line of bytes.toString('utf8', 0, bytesRead).split('\n')) {
        if (!(line.includes('"user"') || line.includes('"queued_command"')) || line.includes('"tool_result"')) continue
        try {
          const row = JSON.parse(line)
          if (row.sessionId !== undefined && String(row.sessionId).toLowerCase() !== candidate.id) continue
          const timestamp = activityTimestamp(row)
          if (timestamp !== null && timestamp > record.at) return false
        } catch { /* Incomplete boundary lines do not change archive state. */ }
      }
    }
  } finally { await handle.close() }
  return true
}
function usableModel(value) { return typeof value === 'string' && value.length > 0 && !/[\s\x00-\x1f<>]/.test(value) && !value.startsWith('-') && !['synthetic','unknown'].includes(value) }
async function metadata(candidate) {
  let rows = 0, cwd = '', title = '', model = null, permissionMode = null
  for await (const row of readJsonLines(candidate.file)) {
    if (++rows > 160) break
    if (row.isSidechain || !['user', 'assistant', 'system'].includes(row.type)) continue
    if (String(row.sessionId).toLowerCase() !== candidate.id) throw new Error('本地记录的会话 ID 与文件名不一致')
    if (typeof row.cwd === 'string' && path.isAbsolute(row.cwd)) cwd ||= row.cwd
    if (row.type === 'user' && !row.isMeta && !row.isCompactSummary) title ||= shorten(scrub(textOf(row.message?.content)).replace(/\s+/g, ' ').trim(), 120)
    if (row.type === 'assistant' && usableModel(row.message?.model)) model = row.message.model
    if (['acceptEdits','auto','manual','dontAsk','plan'].includes(row.permissionMode)) permissionMode = row.permissionMode
    if (cwd && title && model) break
  }
  if (!cwd) throw new Error('本地会话缺少可验证的绝对工作目录')
  return { id: candidate.id, cwd, title: title || candidate.id, model, permissionMode, updatedAt: new Date(candidate.modified).toISOString() }
}
async function usesConfiguredHistory(claudeHome) {
  const requested = rootDir(claudeHome), configured = rootDir()
  if (path.relative(requested, configured) === '') return true
  try {
    const actual = await fs.promises.realpath(path.join(requested, 'projects'))
    const original = await fs.promises.realpath(path.join(configured, 'projects'))
    return path.relative(actual, original) === ''
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}
async function excludedSessionIds({ claudeHome, limit, excludeSessionId, archivedSessionIds = [], vscodeStoragePaths }) {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('limit must be a positive safe integer')
  if (excludeSessionId !== undefined && (typeof excludeSessionId !== 'string' || !UUID.test(excludeSessionId))) throw new Error('excludeSessionId must be a valid session ID')
  if (!(Array.isArray(archivedSessionIds) || archivedSessionIds instanceof Set) || [...archivedSessionIds].some(id => typeof id !== 'string' || !UUID.test(id))) throw new Error('archivedSessionIds must contain valid session IDs')
  if (vscodeStoragePaths !== undefined && (!Array.isArray(vscodeStoragePaths) || vscodeStoragePaths.some(file => typeof file !== 'string' || !path.isAbsolute(file)))) throw new Error('vscodeStoragePaths must contain absolute database paths')
  // Alternate transcript roots are isolated by default (including fixtures).
  // Callers can explicitly supply editor storage paths or known archived IDs.
  const archived = await vscodeArchives(vscodeStoragePaths ?? (await usesConfiguredHistory(claudeHome) ? defaultVscodeStoragePaths() : []))
  for (const id of archivedSessionIds) archived.add(id.toLowerCase())
  if (excludeSessionId) archived.add(excludeSessionId.toLowerCase())
  return archived
}
async function recheckArchives(listed, options) {
  const visible = []
  for (const entry of listed) {
    try { if (!await nativeArchived(entry.candidate)) visible.push(entry) } catch { continue }
  }
  if (!visible.length) return []
  const latestExcluded = await excludedSessionIds(options)
  return visible.filter(entry => !latestExcluded.has(entry.candidate.id))
}
export async function listClaudeChats(options = {}) {
  const { claudeHome, limit } = options
  const excluded = await excludedSessionIds(options)
  const candidates = await files(claudeHome), counts = new Map()
  for (const candidate of candidates) counts.set(candidate.id, (counts.get(candidate.id) || 0) + 1)
  let listed = []
  for (const candidate of candidates) {
    if (counts.get(candidate.id) !== 1 || excluded.has(candidate.id)) continue
    try { if (!await nativeArchived(candidate)) listed.push({ candidate, chat: await metadata(candidate) }) } catch { /* Bad/foreign logs never become selectable. */ }
    if (listed.length === limit) {
      listed = await recheckArchives(listed, options)
      if (listed.length === limit) return listed.map(entry => entry.chat)
    }
  }
  return (await recheckArchives(listed, options)).map(entry => entry.chat)
}
export async function createClaudeChatSnapshot(options = {}) {
  const chats = await listClaudeChats(options)
  return { version: 1, createdAt: new Date().toISOString(), entries: chats.map((chat, index) => ({ ...chat, number: index + 1 })) }
}
export function resolveClaudeChatSelection(snapshot, selection) {
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.entries)) throw new Error('会话编号快照无效，请重新运行 /handoff')
  const ids = new Set()
  for (const [index, entry] of snapshot.entries.entries()) {
    if (!entry || entry.number !== index + 1 || typeof entry.id !== 'string' || !UUID.test(entry.id) || ids.has(entry.id.toLowerCase())) throw new Error('会话编号快照无效，请重新运行 /handoff')
    ids.add(entry.id.toLowerCase())
  }
  const value = String(selection ?? '').trim()
  const entry = /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
    ? snapshot.entries.find(item => item.number === Number(value))
    : UUID.test(value) ? snapshot.entries.find(item => item.id.toLowerCase() === value.toLowerCase()) : undefined
  if (!entry) throw new Error('请选择刚才列表中的编号或完整会话 ID；不会改用其他聊天')
  return { ...entry }
}
async function selectedFile(claudeHome, selectedId, filters, expectedFile) {
  const matches = await files(claudeHome, selectedId)
  if (filters) {
    const excluded = await excludedSessionIds({ claudeHome, ...filters })
    if (matches.length !== 1 || (expectedFile && matches[0].file !== expectedFile) || excluded.has(selectedId) || await nativeArchived(matches[0])) throw new Error('The selected source is missing or archived; choose again from /handoff')
  }
  if (matches.length !== 1) throw new Error(matches.length ? '存在多个同 ID 的本地记录，不能确定来源' : '找不到所选会话的本地记录；不会改用其他聊天')
  return matches[0]
}
export async function readClaudeChat({ sessionId, claudeHome, note = '', activeOnly = false, ...filters } = {}) {
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) throw new Error('请选择有效的 Claude Code 会话 ID')
  const selectedId = sessionId.toLowerCase()
  const candidate = await selectedFile(claudeHome, selectedId, activeOnly ? filters : null)
  const source = await metadata(candidate), buffer = new RecoveryText()
  const warnings = [], seen = new Set()
  let malformed = 0, oversized = 0, lastPrompt
  for await (const row of readJsonLines(candidate.file, kind => kind === 'malformed' ? malformed++ : oversized++)) {
    const queued = row.type === 'attachment' && row.attachment?.type === 'queued_command'
    if (row.isSidechain || (!queued && !['user', 'assistant', 'system'].includes(row.type))) continue
    const queuedText = queued ? queuedPrompt(row) : ''
    if (queued && !queuedText) continue
    if ((!queued || row.sessionId !== undefined) && String(row.sessionId).toLowerCase() !== source.id) throw new Error('记录包含其他会话，已停止读取')
    // UUIDs de-duplicate replayed messages with a bounded cache.
    if (row.uuid && seen.has(row.uuid)) continue
    if (row.uuid) { seen.add(row.uuid); if (seen.size > 4096) seen.delete(seen.values().next().value) }
    if (row.type === 'assistant' && usableModel(row.message?.model)) source.model = row.message.model
    if (['acceptEdits','auto','manual','dontAsk','plan'].includes(row.permissionMode)) source.permissionMode = row.permissionMode
    if (row.type === 'system') continue
    const content = row.message?.content
    const text = queuedText || textOf(content).trim()
    if (queued || (row.type === 'user' && text && !row.isMeta && !row.isCompactSummary)) {
      const timestamp = Date.parse(row.timestamp)
      if (lastPrompt && lastPrompt.queued !== queued && lastPrompt.timestamp === timestamp && lastPrompt.text === text) lastPrompt = undefined
      else {
        lastPrompt = { queued, timestamp, text }
        buffer.add('user', text)
      }
    } else if (!row.isMeta || row.isCompactSummary) buffer.add(row.type, text, row.isCompactSummary === true)
    if (!queued && Array.isArray(content)) for (const block of content) {
      if (block?.type === 'tool_result') buffer.add('tool', textOf(block.content))
    }
  }
  if (activeOnly) await selectedFile(claudeHome, selectedId, filters, candidate.file)
  if (malformed) warnings.push(`${malformed} 行无效或未写完整，已跳过`)
  if (oversized) warnings.push(`${oversized} 行过大，已跳过附件或输出`)
  if (!buffer.first && !buffer.compact) throw new Error('记录中没有可交接的用户目标或压缩摘要')
  return { ...source, logPath: candidate.file, warnings, stats: buffer.counts, summary: buffer.summary({ platform: 'Claude Code', sessionId: source.id, cwd: source.cwd, logPath: candidate.file, note, warnings }) }
}
