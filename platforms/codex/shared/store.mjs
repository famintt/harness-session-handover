/** Durable portable records, isolated from DSH's existing state.json. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { buildContinuationPrompt, continuationTitle, SUMMARY_MAX_CHARS, truncate } from './core.mjs'

export const PLATFORMS = Object.freeze(['codex', 'claude-code'])
const MAX_RECORD_BYTES = 256 * 1024
const PREPARED_RECORD_BYTES = MAX_RECORD_BYTES - 64 * 1024
const MAX_PROGRESS_BYTES = 20 * 1024

function safeJsonValue(value, maxBytes) {
  try {
    const encoded = JSON.stringify(value)
    if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > maxBytes) return null
    return JSON.parse(encoded)
  } catch { return null }
}
function boundedMessages(messages) {
  const source = Array.isArray(messages) ? messages.slice(-80) : []
  const output = []
  for (let index = source.length - 1; index >= 0; index -= 1) {
    const message = source[index]
    if (!message || !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string') continue
    let content = truncate(message.content, 1800)
    let candidate = { role: message.role, content }
    while (content && Buffer.byteLength(JSON.stringify([candidate, ...output])) > MAX_PROGRESS_BYTES) {
      content = truncate(content, Math.floor(content.length / 2))
      candidate = { role: message.role, content }
    }
    const next = [candidate, ...output]
    if (Buffer.byteLength(JSON.stringify(next)) <= MAX_PROGRESS_BYTES) output.unshift(candidate)
  }
  return output
}

export function requirePlatform(platform) {
  if (!PLATFORMS.includes(platform)) throw new Error('platform must be codex or claude-code')
  return platform
}
export function defaultStateDir() {
  return path.join(os.homedir(), '.session-handoff')
}
export function recordId(platform, sourceSessionId) {
  requirePlatform(platform)
  if (typeof sourceSessionId !== 'string' || !sourceSessionId.trim()) throw new Error('source session ID is required')
  return createHash('sha256').update(platform + '\0' + sourceSessionId).digest('hex').slice(0, 32)
}

export class FileStore {
  constructor(directory = defaultStateDir()) { this.directory = path.resolve(directory) }
  file(id, extension = 'json') {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('invalid handoff record ID')
    return path.join(this.directory, `${id}.${extension}`)
  }
  read(id) {
    const file = this.file(id)
    let bytes
    try {
      if (fs.statSync(file).size > MAX_RECORD_BYTES) throw new Error('handoff record is too large')
      bytes = fs.readFileSync(file, 'utf8')
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    const record = JSON.parse(bytes)
    if (record?.version !== 1 || record.id !== id || !PLATFORMS.includes(record.platform)) throw new Error('invalid handoff record')
    return record
  }
  write(record) {
    const file = this.file(record.id)
    const bytes = JSON.stringify({ ...record, updatedAt: new Date().toISOString() }, null, 2)
    if (Buffer.byteLength(bytes) > MAX_RECORD_BYTES) throw new Error('handoff record is too large')
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx', flush: true })
      fs.renameSync(temp, file)
    } finally { try { fs.unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error } }
    return this.read(record.id)
  }
  summary(id, text, extension = 'md') {
    const file = this.file(id, extension)
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx', flush: true })
      fs.renameSync(temp, file)
    } finally { try { fs.unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error } }
    return file
  }
  list() {
    let names
    try { names = fs.readdirSync(this.directory) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
    return names.filter(name => /^[a-f0-9]{32}\.json$/.test(name)).map(name => this.read(name.slice(0, -5)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  async locked(id, work) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const file = this.file(id, 'lock')
    const token = randomUUID()
    // Never steal locks automatically. A read/compare/unlink sequence cannot safely
    // reclaim a dead owner's file while multiple processes compete to replace it.
    try { fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname(), token }), { flag: 'wx', mode: 0o600, flush: true }) }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      throw new Error(`handoff record is already locked; inspect ${file} and its target before manually removing a stale lock`)
    }
    try { return await work() }
    finally {
      try { if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.unlinkSync(file) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
}

/** The summary must exist durably before a record can become deliverable. */
export async function prepareHandoff(store, input) {
  const platform = requirePlatform(input.platform)
  const id = recordId(platform, input.sourceSessionId)
  return store.locked(id, async () => {
    const existing = store.read(id)
    if (existing) return existing
    if (typeof input.summary !== 'string' || !input.summary.trim()) throw new Error('a nonempty summary is required')
    if (input.summary.length > SUMMARY_MAX_CHARS) throw new Error(`summary exceeds ${SUMMARY_MAX_CHARS} characters; shorten it before preparing`)
    if (!path.isAbsolute(input.cwd)) throw new Error('an absolute working directory is required')
    if (!fs.statSync(input.cwd).isDirectory()) throw new Error('working directory must exist')
    const goal = input.goal ?? ''
    if (typeof goal !== 'string' || Buffer.byteLength(goal) > 100 * 1024) throw new Error('original goal must be text of at most 100 KiB')
    if (input.goalPath && (!path.isAbsolute(input.goalPath) || !fs.statSync(input.goalPath).isFile())) throw new Error('original goal document must be an existing absolute file')
    const route = input.route ?? {}
    const budget = input.budget ?? {}
    if (!route || typeof route !== 'object' || Array.isArray(route) || !budget || typeof budget !== 'object' || Array.isArray(budget)) throw new Error('route and budget must be JSON objects')
    const routeCopy = safeJsonValue(route, 12 * 1024)
    const budgetCopy = safeJsonValue(budget, 4 * 1024)
    if (!routeCopy || !budgetCopy) throw new Error('route or budget metadata is too large or not JSON serializable')
    const goalPath = input.goalPath ?? (goal ? store.file(id, 'goal.md') : null)
    const summaryPath = store.file(id, 'md')
    const record = {
      version: 1, id, platform, sourceSessionId: input.sourceSessionId,
      requestId: randomUUID(), phase: 'prepared', targetSessionId: null,
      summary: input.summary, summaryPath,
      goal: truncate(goal, 8000), goalPath, cwd: input.cwd,
      route: routeCopy, budget: budgetCopy,
      createdAt: new Date().toISOString(), outcome: null, error: null,
    }
    if (Buffer.byteLength(JSON.stringify(record, null, 2)) > PREPARED_RECORD_BYTES) throw new Error('handoff metadata is too large; reduce route and budget fields')
    if (goal && !input.goalPath) store.summary(id, goal, 'goal.md')
    store.summary(id, input.summary)
    return store.write(record)
  })
}

/** A launch whose outcome is unknown is never retried silently. */
export async function executeRecord(store, id, adapter, options = {}) {
  return store.locked(id, async () => {
    let record = store.read(id)
    if (!record) throw new Error('handoff record does not exist')
    if (record.phase === 'finished') return { record, result: record.result, reused: true }
    if (record.phase !== 'prepared') {
      throw new Error(`delivery outcome is uncertain for ${id}; inspect target ${record.targetSessionId ?? '(not recorded)'} before manually continuing it`)
    }
    if (options.signal?.aborted) {
      return { record, result: { sessionId: null, outcome: 'cancelled', reason: 'cancelled before launch', messages: [], counters: {}, route: record.route }, reused: false }
    }
    // All side effects after this write are at most one attempt for this record.
    record = store.write({ ...record, phase: 'launching', startedAt: new Date().toISOString() })
    let result
    try {
      result = await adapter({
        cwd: record.cwd, route: record.route, budget: record.budget, sourceSessionId: record.sourceSessionId,
        prompt: options.initialPrompt ?? buildContinuationPrompt(record),
        ...(record.platform === 'codex' && options.initialPrompt === undefined ? { title: continuationTitle(record) } : {}),
        executable: options.executable, signal: options.signal,
        onEvent(event) {
          const sessionId = event?.sessionId ?? event?.data?.sessionId
          if (event?.kind === 'session' && typeof sessionId === 'string' && sessionId) {
            if (sessionId === record.sourceSessionId) throw new Error('adapter reused source session instead of creating a fresh conversation')
            if (record.targetSessionId && record.targetSessionId !== sessionId) throw new Error('adapter changed the target session ID during one launch')
            record = store.write({ ...record, targetSessionId: sessionId })
          }
          options.onEvent?.(event)
        },
      })
      if (!['complete', 'handoff', 'error', 'cancelled'].includes(result?.outcome)) throw new Error('adapter returned an invalid outcome')
      if (result.sessionId && (result.sessionId === record.sourceSessionId || (record.targetSessionId && result.sessionId !== record.targetSessionId))) throw new Error('adapter returned a conflicting session ID')
      if (['complete', 'handoff'].includes(result.outcome) && (typeof result.sessionId !== 'string' || !result.sessionId)) throw new Error('adapter returned no verified session ID')
      if (!safeJsonValue(result.route ?? record.route, 12 * 1024)) throw new Error('adapter returned invalid route metadata')
    } catch (error) {
      store.write({ ...record, phase: 'uncertain', error: truncate(error.message, 2000) })
      throw error
    }
    const persistedResult = {
      sessionId: result.sessionId ?? record.targetSessionId, outcome: result.outcome,
      reason: result.reason == null ? null : truncate(String(result.reason), 2000),
      error: result.error ? truncate(typeof result.error === 'string' ? result.error : JSON.stringify(result.error), 2000) : null,
      counters: safeJsonValue(result.counters ?? {}, 4 * 1024) ?? {},
      route: safeJsonValue(result.route ?? record.route, 12 * 1024),
      ...(['applied', 'unsupported'].includes(result.titleStatus) ? { titleStatus: result.titleStatus } : {}),
      // Bound serialized bytes, including escaped content, so saving after work cannot overflow.
      messages: boundedMessages(result.messages),
    }
    let finished = { ...record, phase: 'finished', targetSessionId: persistedResult.sessionId, outcome: result.outcome, result: persistedResult }
    while (Buffer.byteLength(JSON.stringify(finished, null, 2)) > MAX_RECORD_BYTES - 1024 && persistedResult.messages.length) persistedResult.messages.shift()
    if (Buffer.byteLength(JSON.stringify(finished, null, 2)) > MAX_RECORD_BYTES - 1024) throw new Error('completed handoff metadata exceeds the reserved record capacity; inspect the target before recovery')
    record = store.write(finished)
    return { record, result, reused: false }
  })
}
