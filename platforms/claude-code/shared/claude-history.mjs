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
async function files(home) {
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
      const file = await fs.promises.realpath(path.join(folder, entry.name))
      if (!inside(root, file)) continue
      result.push({ id: entry.name.slice(0, -6).toLowerCase(), file, modified: (await fs.promises.stat(file)).mtimeMs })
    }
  }
  return result.sort((a, b) => b.modified - a.modified)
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
export async function listClaudeChats({ claudeHome, limit = 50 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('limit must be 1..200')
  const result = []
  for (const candidate of await files(claudeHome)) {
    try { result.push(await metadata(candidate)) } catch { /* Bad/foreign logs never become selectable. */ }
    if (result.length >= limit) break
  }
  return result
}
export async function readClaudeChat({ sessionId, claudeHome, note = '' } = {}) {
  if (!UUID.test(sessionId ?? '')) throw new Error('请选择有效的 Claude Code 会话 ID')
  const matches = (await files(claudeHome)).filter(x => x.id === sessionId.toLowerCase())
  if (matches.length !== 1) throw new Error(matches.length ? '存在多个同 ID 的本地记录，不能确定来源' : '找不到所选会话的本地记录；不会改用其他聊天')
  const candidate = matches[0], source = await metadata(candidate), buffer = new RecoveryText()
  const warnings = [], seen = new Set()
  let malformed = 0, oversized = 0
  for await (const row of readJsonLines(candidate.file, kind => kind === 'malformed' ? malformed++ : oversized++)) {
    if (row.isSidechain || !['user', 'assistant', 'system'].includes(row.type)) continue
    if (String(row.sessionId).toLowerCase() !== source.id) throw new Error('记录包含其他会话，已停止读取')
    // UUIDs de-duplicate replayed messages with a bounded cache.
    if (row.uuid && seen.has(row.uuid)) continue
    if (row.uuid) { seen.add(row.uuid); if (seen.size > 4096) seen.delete(seen.values().next().value) }
    if (row.type === 'assistant' && usableModel(row.message?.model)) source.model = row.message.model
    if (['acceptEdits','auto','manual','dontAsk','plan'].includes(row.permissionMode)) source.permissionMode = row.permissionMode
    if (row.type === 'system') continue
    const content = row.message?.content
    if (!row.isMeta || row.isCompactSummary) buffer.add(row.type, textOf(content), row.isCompactSummary === true)
    if (Array.isArray(content)) for (const block of content) {
      if (block?.type === 'tool_result') buffer.add('tool', textOf(block.content))
    }
  }
  if (malformed) warnings.push(`${malformed} 行无效或未写完整，已跳过`)
  if (oversized) warnings.push(`${oversized} 行过大，已跳过附件或输出`)
  if (!buffer.first && !buffer.compact) throw new Error('记录中没有可交接的用户目标或压缩摘要')
  return { ...source, logPath: candidate.file, warnings, stats: buffer.counts, summary: buffer.summary({ platform: 'Claude Code', sessionId: source.id, cwd: source.cwd, logPath: candidate.file, note, warnings }) }
}
