/** Durable desktop handoff snapshots. This module never creates or messages a chat. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { SUMMARY_MAX_CHARS } from './core.mjs'

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const PHASES = new Set(['prepared', 'launching', 'queued', 'accepted', 'delivered', 'uncertain'])
const MAX_RECORD_BYTES = 256 * 1024

function identifier(value, name) {
  if (typeof value !== 'string' || !value || value.length > 256 || /\s|[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${name} must be a nonempty identifier without whitespace or control characters`)
  }
  return value
}

function directory(value, name, { absolute = false } = {}) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error(`${name} must be a nonempty path`)
  if (absolute && !path.isAbsolute(value)) throw new Error(`${name} must be an absolute path`)
  return path.resolve(value)
}

function recordId(value) {
  if (typeof value !== 'string' || !ID.test(value)) throw new Error('invalid desktop handoff record ID')
  return value
}

function atomicWrite(file, content) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o600, flush: true })
    fs.renameSync(temporary, file)
  } finally {
    try { fs.unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

export function defaultDesktopStateDir() {
  return path.join(os.homedir(), '.session-handoff', 'desktop')
}

export function desktopPrompt({ token, cwd, summary, summaryPath }) {
  return [
    token, '',
    `新聊天的标题只用 ${token}；若宿主提供重命名工具，请将当前接手聊天设置为这个标题。`, '',
    `原工作目录：${cwd}`,
    `交接文档：${summaryPath}`, '',
    '请在上面的原工作目录继续任务；新聊天默认目录可能不同。先遵循该目录适用的工作区指令。',
    '下面的交接摘要已内嵌，无需依赖旧聊天历史。保持用户的原目标、限制和已作出的决定，核对尚未确认的事实。',
    '“交接继续／换个聊天继续”的操作已由本次新聊天完成；不要把它作为待办再次创建聊天或重复交接。',
    '先简短说明接到的进度和下一步，然后直接完成摘要里的未完成工作。若摘要明确说明原任务已完成，则说明结果并等待用户。',
    '如需原目录访问授权，明确说明需要访问的目录，不要在新目录重新创建项目。', '',
    '--- 交接摘要 ---', summary, '--- 摘要结束 ---',
  ].join('\n')
}

export class DesktopStore {
  constructor(stateDir = defaultDesktopStateDir()) {
    this.directory = directory(stateDir, 'state directory')
  }

  file(id, extension = 'json') {
    return path.join(this.directory, `${recordId(id)}.${extension}`)
  }

  read(id) {
    const file = this.file(id)
    if (fs.statSync(file).size > MAX_RECORD_BYTES) throw new Error('desktop handoff record is too large')
    const record = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (record?.version !== 1 || record.id !== id || !PHASES.has(record.phase)
        || typeof record.prompt !== 'string' || typeof record.summary !== 'string'
        || !path.isAbsolute(record.cwd ?? '')) throw new Error('invalid desktop handoff record')
    return record
  }

  write(record) {
    const next = { ...record, updatedAt: new Date().toISOString() }
    const content = JSON.stringify(next, null, 2) + '\n'
    if (Buffer.byteLength(content) > MAX_RECORD_BYTES) throw new Error('desktop handoff record is too large')
    atomicWrite(this.file(next.id), content)
    return next
  }

  async locked(id, operation) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const lock = this.file(id, 'lock')
    const token = randomUUID()
    // Wait briefly for another local update; never remove or take over an existing lock.
    const deadline = Date.now() + 1500
    for (;;) {
      try {
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), token }), { flag: 'wx', mode: 0o600, flush: true })
        break
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        if (Date.now() >= deadline) throw new Error(`desktop handoff record is locked; inspect ${lock} and the target chat before recovery`)
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    }
    try { return await operation() }
    finally {
      try { if (JSON.parse(fs.readFileSync(lock, 'utf8')).token === token) fs.unlinkSync(lock) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
}

export async function prepareDesktop(store, input) {
  if (typeof input.summary !== 'string' || !input.summary.trim()) throw new Error('a nonempty summary is required')
  if (input.summary.length > SUMMARY_MAX_CHARS) throw new Error(`summary exceeds ${SUMMARY_MAX_CHARS} characters; shorten it before preparing`)
  const cwd = directory(input.cwd, 'working directory', { absolute: true })
  if (!fs.statSync(cwd).isDirectory()) throw new Error('working directory must exist and be a directory')
  const sourceSessionId = input.sourceSessionId == null ? null : identifier(input.sourceSessionId, 'source session ID')
  const sourceTitle = input.title === undefined ? null : input.title
  if (sourceTitle !== null && (typeof sourceTitle !== 'string' || !sourceTitle.trim() || sourceTitle.length > 200 || /[\x00-\x1f\x7f]/.test(sourceTitle))) throw new Error('title must contain 1–200 characters on one line')
  const id = randomUUID()
  return store.locked(id, async () => {
    const summaryPath = store.file(id, 'md')
    const promptPath = store.file(id, 'prompt.md')
    const token = `handoff-${id.replaceAll('-', '').slice(0, 12)}`
    const prompt = desktopPrompt({ token, cwd, summary: input.summary, summaryPath })
    const record = {
      version: 1, id, token, title: token, sourceTitle: sourceTitle?.trim() ?? null, sourceSessionId, cwd,
      phase: 'prepared', recordPath: store.file(id), summaryPath, promptPath,
      summary: input.summary, prompt,
      targetThreadId: null, targetHostId: null, clientThreadId: null, error: null,
      createdAt: new Date().toISOString(),
    }
    if (Buffer.byteLength(JSON.stringify(record, null, 2)) > MAX_RECORD_BYTES - 8192) throw new Error('desktop handoff snapshot is too large')
    atomicWrite(summaryPath, input.summary)
    atomicWrite(promptPath, prompt)
    return store.write(record)
  })
}

export async function claimDesktop(store, id) {
  return store.locked(id, async () => {
    const record = store.read(id)
    if (record.phase !== 'prepared') return { launchAllowed: false, record }
    return { launchAllowed: true, record: store.write({ ...record, phase: 'launching', claimedAt: new Date().toISOString() }) }
  })
}

export async function queueDesktop(store, id, clientThreadId) {
  identifier(clientThreadId, 'client thread ID')
  return store.locked(id, async () => {
    const record = store.read(id)
    if (!['launching', 'queued', 'uncertain', 'delivered'].includes(record.phase)) throw new Error('claim the handoff before recording a queued chat')
    if (record.clientThreadId && record.clientThreadId !== clientThreadId) throw new Error('queued client thread ID is immutable')
    if (record.phase === 'delivered') {
      if (record.clientThreadId === clientThreadId) return record
      throw new Error('handoff already delivered; cannot attach a new queued chat')
    }
    return store.write({ ...record, phase: 'queued', clientThreadId, error: null })
  })
}

export async function deliverDesktop(store, id, threadId, hostId) {
  identifier(threadId, 'target thread ID')
  if (hostId !== undefined) identifier(hostId, 'target host ID')
  return store.locked(id, async () => {
    const record = store.read(id)
    if (!['launching', 'queued', 'uncertain', 'delivered'].includes(record.phase)) throw new Error('claim the handoff before recording a delivered chat')
    if (threadId === record.sourceSessionId) throw new Error('target thread must differ from the source session')
    // Only the native tool can verify a target. A resolved thread ID may share
    // the queued ID's spelling; preserve their distinct roles, not an assumed format.
    if (record.targetThreadId && record.targetThreadId !== threadId) throw new Error('target thread ID is immutable')
    if (record.targetHostId && hostId !== undefined && record.targetHostId !== hostId) throw new Error('target host ID is immutable')
    if (record.phase === 'delivered' && (hostId === undefined || hostId === record.targetHostId)) return record
    return store.write({ ...record, phase: 'delivered', targetThreadId: threadId,
      targetHostId: hostId ?? record.targetHostId, deliveredAt: record.deliveredAt ?? new Date().toISOString(), error: null })
  })
}

export async function markDesktopUncertain(store, id, error) {
  if (error !== undefined && (typeof error !== 'string' || !error.trim() || error.length > 2000 || error.includes('\0'))) throw new Error('error must contain 1–2000 characters')
  return store.locked(id, async () => {
    const record = store.read(id)
    if (!['launching', 'queued', 'uncertain'].includes(record.phase)) throw new Error('only an attempted, undelivered launch can be uncertain')
    return store.write({ ...record, phase: 'uncertain', error: error ?? record.error ?? 'The result of creating the chat is unknown; inspect before continuing.' })
  })
}
