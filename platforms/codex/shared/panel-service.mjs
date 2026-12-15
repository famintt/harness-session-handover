/** Local MCP App actions: history extraction and durable delivery receipts, no model calls. */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DesktopStore, prepareDesktop, claimDesktop, defaultDesktopStateDir } from './desktop.mjs'
import { truncate } from './core.mjs'
import { listLocalChats, readLocalChat } from './local-history.mjs'

const ATTEMPT_PHASES = new Set(['launching', 'queued', 'accepted', 'delivered', 'uncertain'])
const RECORD_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/
const MAX_SCAN_RECORDS = 2048

function sourceId(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /\s|[\x00-\x1f\x7f]/.test(value)) throw new Error('请选择要交接的来源聊天。')
  return value
}

function selectedSource(args, meta, { global = false } = {}) {
  if (Object.hasOwn(args, 'sourceThreadId')) return { threadId: sourceId(args.sourceThreadId), activeOnly: args.activeOnly === true }
  if (!global && typeof meta?.threadId === 'string' && meta.threadId) return { threadId: sourceId(meta.threadId), activeOnly: true }
  return null
}

function sourceLockId(id) {
  const hex = createHash('sha256').update('desktop-panel-source\0' + id).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function readRecords(store) {
  let names
  try { names = fs.readdirSync(store.directory).filter(name => RECORD_FILE.test(name)) }
  catch (error) { if (error.code === 'ENOENT') return { records: [], incomplete: false, warnings: [] }; throw error }
  const incomplete = names.length > MAX_SCAN_RECORDS
  const warnings = incomplete ? ['交接记录较多，本次仅检查部分记录；为避免重复启动，创建功能暂不可用。'] : []
  const records = []
  for (const name of names.slice(0, MAX_SCAN_RECORDS)) {
    try { records.push(store.read(name.slice(0, -5))) }
    catch { warnings.push(`无法读取交接记录 ${name}，请检查记录后再创建新聊天。`) }
  }
  records.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return { records, incomplete: incomplete || warnings.length > 0, warnings }
}

function compactRecord(record) {
  if (!record) return null
  const keys = ['id', 'token', 'phase', 'sourceSessionId', 'title', 'summaryPath', 'promptPath', 'recordPath', 'targetThreadId', 'targetHostId', 'clientThreadId', 'error', 'createdAt', 'updatedAt', 'submissionAcceptedAt']
  return Object.fromEntries(keys.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]))
}

function sourceView(chat) {
  return { id: chat.id, title: chat.title, cwd: chat.cwd, stats: chat.stats, warnings: chat.warnings ?? [] }
}

export function createPanelService({ codexHome, stateDir = defaultDesktopStateDir(), list = listLocalChats, read = readLocalChat } = {}) {
  const store = new DesktopStore(stateDir)

  async function status(args = {}, meta = {}, { global = false } = {}) {
    const selection = selectedSource(args, meta, { global: global || args.globalView === true })
    const warnings = []
    let chats = []
    try { chats = await list({ codexHome, limit: 50 }) }
    catch (error) { warnings.push(`无法读取本地聊天列表：${error.message}`) }
    let source = null
    if (selection) {
      try { source = sourceView(await read({ ...selection, codexHome })) }
      catch (error) {
        if (selection.activeOnly) chats = chats.filter(chat => chat.id !== selection.threadId.toLowerCase())
        warnings.push(`没有读到所选聊天的本地记录：${error.message}`)
      }
    }
    const scanned = readRecords(store)
    warnings.push(...scanned.warnings)
    const records = source ? scanned.records.filter(record => record.sourceSessionId === source.id) : []
    return { source, chats, latest: compactRecord(records[0]), attempt: compactRecord(records.find(record => ATTEMPT_PHASES.has(record.phase))), warnings, mode: global || args.globalView === true ? 'global' : 'thread' }
  }

  async function prepare(args = {}, meta = {}) {
    const selection = selectedSource(args, meta, { global: args.globalView === true })
    if (!selection) throw new Error('请选择要交接的来源聊天。')
    if (args.note !== undefined && typeof args.note !== 'string') throw new Error('交接备注必须是文本。')
    const note = truncate((args.note ?? '').trim(), 2000)
    const chat = await read({ ...selection, codexHome })
    const summary = truncate(chat.summary, 17950) + (note ? `\n\n## 本次交接备注\n${note}\n` : '')
    const record = await prepareDesktop(store, { sourceSessionId: chat.id, cwd: chat.cwd, summary, title: `继续：${truncate(chat.title || '当前任务', 170)}` })
    return { ...record, source: sourceView(chat) }
  }

  async function claim(args = {}) {
    const record = store.read(args.recordId)
    const id = sourceId(record.sourceSessionId)
    return store.locked(sourceLockId(id), async () => {
      const scanned = readRecords(store)
      if (scanned.incomplete) throw new Error('部分交接记录无法完整检查，暂不创建新聊天，以免重复交接。')
      const attempt = scanned.records.find(item => item.sourceSessionId === id && ATTEMPT_PHASES.has(item.phase))
      if (attempt) return { launchAllowed: false, record: attempt, blockingAttempt: compactRecord(attempt) }
      return claimDesktop(store, record.id)
    })
  }

  async function receipt(args = {}) {
    if (!['accepted', 'uncertain'].includes(args.outcome)) throw new Error('无效的交接回执状态。')
    if (args.error !== undefined && typeof args.error !== 'string') throw new Error('错误信息必须是文本。')
    return store.locked(args.recordId, async () => {
      const record = store.read(args.recordId)
      if (record.phase === 'accepted' || record.phase === 'delivered') return record
      if (!['launching', 'queued', 'uncertain'].includes(record.phase)) throw new Error('尚未开始创建，不能登记发送回执。')
      if (args.outcome === 'accepted') return store.write({ ...record, phase: 'accepted', submissionAcceptedAt: new Date().toISOString(), error: null })
      return store.write({ ...record, phase: 'uncertain', error: truncate(args.error || '创建结果不明；请先检查新聊天，不要重复启动。', 2000) })
    })
  }

  return { store, status, prepare, claim, receipt }
}
