/**
 * dsh-session-handoff — Host plugin: threshold tracking, structured summary,
 * idempotent creation of a continuation session, and a continuation prompt.
 *
 * Design constraints agreed with the integrator:
 *  - model-call counting uses `step/start` + `llm/retry-started` payloads in
 *    `event.data` (never `request/header`, which is log-only);
 *  - the automatic path runs only for providers in `limits.autoProviders`
 *    (default `xinchi`) and only on requests observed live after plugin start,
 *    so installing never fires on the session that is already over limit;
 *  - once the upstream limit is already reported
 *    (`session_turn_limit_exceeded`) the summary comes from a local log
 *    extraction, never from another model request;
 *  - the source session is never archived, renamed, deleted or forked, and the
 *    global default model is never changed;
 *  - every step is persisted, so a crash mid-handoff resumes instead of
 *    starting a second continuation session.
 *
 * Host surfaces (installed sources checked):
 *  - `ctx.commands.register({definitionId, name, description, handler})` returns a disposer.
 *    `CommandInvocation = {commandId, agent, rawInput, attachments, signal}`.
 *  - `ctx.tools.register(definition)` requires `output {schema, render}` and returns a disposer.
 *  - `ctx.sessionProjections.register(definition)` resolves a `ProjectionHandle`.
 *  - `ctx.on('session/event', (session, event) => void)` returns a disposer.
 *  - `ctx.agents.create({sessionId, meta})`, `ctx.agents.get(id)`,
 *    `ctx.sessions.get(id)`, `agent.whenIdle()`, `agent.followup(message)`.
 *
 * @module dsh-session-handoff
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RecoveryText, textOf } from '../../shared/recovery-text.mjs'
import { DshPicker } from '../../shared/dsh-picker.mjs'

import {
  DEFAULT_LIMITS,
  advance,
  assess,
  autoRequestCount,
  buildSummary,
  countEvents,
  createRecord,
  emptyCounts,
  extractLines,
  handoffKey,
  hasSummary,
  isAutoProvider,
  isDeliverable,
  normalizeLimits,
  planNext,
  resultOf,
  stableHash,
  truncate,
} from './compat.mjs'
import { buildContinuationPrompt, handoffTitle } from '../../shared/core.mjs'

export const name = 'session-handoff'

/** Required host services; `workspaceRegistry` is used opportunistically when present. */
export const inject = ['sessions', 'agents', 'commands', 'tools', 'sessionProjections', 'llm']

/** Command name surfaced in the UI, and the tool name offered to the model. */
const COMMAND_NAME = 'handoff'
const TOOL_NAME = 'session_handoff'
const PROJECTION_KEY = 'sessionHandoffHealth'
/** Marker embedded in the continuation prompt so resume can prove delivery. */
const REQUEST_MARKER = 'handoff-request'
/** Bounded nag budget before the automatic path stops asking the model for a summary. */
/**
 * Ask for a structured summary exactly once. Re-asking every request until the
 * upstream cap is what the integrator rejected; the second chance is the
 * `forceLocal` local fallback, which costs no model request.
 */
const MAX_SUMMARY_ATTEMPTS = 1
/** Both readers and writers use the same bound; valid saved receipts must reload. */
const MAX_STATE_BYTES = 32 * 1024 * 1024

/** Duck-typed schema: the runtime only calls `parse` (state seed) or validates the wire view. */
const PASSTHROUGH_SCHEMA = Object.freeze({
  parse(value) {
    return value
  },
  safeParse(value) {
    return { success: true, data: value }
  },
})

/**
 * Fold one session event into the health projection state.
 *
 * Provider attribution mirrors `core.countEvents`: requests open as *pending*
 * and are credited when the following `request/context` (or `model/selection`)
 * names the serving model, so a model switch or the very first request is never
 * charged to the previous provider. Context pressure is the current value, not
 * the historical maximum.
 *
 * @param state - previous immutable state.
 * @param event - committed session event (`payload` is `event.data`).
 * @returns the same reference when this event is not ours.
 */
function foldHealth(state, event) {
  const data = event?.data
  if (data === null || typeof data !== 'object') return state

  const credit = (next, name) => {
    if (next.pending === 0) return next
    if (typeof name !== 'string' || name === '') return { ...next, pending: 0 }
    const attributed = { ...next.attributed, [name]: (next.attributed[name] ?? 0) + next.pending }
    return { ...next, attributed, pending: 0 }
  }

  switch (event.type) {
    case 'turn/end':
      return credit(state, state.provider)
    case 'step/start':
      return {
        ...state,
        steps: state.steps + 1,
        requests: state.requests + 1,
        pending: state.pending + 1,
        turns: data.turn ?? state.turns,
      }
    case 'llm/retry-started':
      return { ...state, requests: state.requests + 1, pending: state.pending + 1 }
    case 'tool/call':
      return { ...state, toolCalls: state.toolCalls + 1 }
    case 'request/context':
    case 'model/selection': {
      const provider = typeof data.provider === 'string' ? data.provider : state.provider
      const window = Number.isFinite(data.contextWindow) && data.contextWindow > 0 ? data.contextWindow : state.contextWindow
      return credit({ ...state, provider, contextWindow: window ?? null }, provider)
    }
    case 'assistant/message': {
      const usage = data.usage
      if (usage === null || typeof usage !== 'object') return state
      const total = Number(usage.inputTokens ?? 0) + Number(usage.cacheReadTokens ?? 0)
        + Number(usage.cacheWriteTokens ?? 0)
      if (!Number.isFinite(total) || total < 0) return state
      const window = state.contextWindow
      return { ...state, contextTokens: total, contextRatio: window ? total / window : null }
    }
    default:
      return state
  }
}

/** Read a tri-state automatic switch; `undefined` means "leave unchanged". */
function readAutomatic(value) {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === 'true' || normalized === 'on' || normalized === '1' || normalized === 'yes') return true
  if (normalized === 'false' || normalized === 'off' || normalized === '0' || normalized === 'no') return false
  return undefined
}

/** Build an ordinary user message without depending on `@deepseek-ai/dsh-llm`. */
function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/** Bounded one-line error text for persistence. */
function errorText(error) {
  if (error instanceof Error) return truncate(`${error.name}: ${error.message}`, 500)
  return truncate(String(error), 500)
}

/**
 * Shared state and behaviour of both the command and the model tool.
 */
class HandoffHub {
  constructor(ctx, { recoveryTimeoutMs = 15000 } = {}) {
    this.ctx = ctx
    this.dir = path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'session-handoff')
    this.stateFile = path.join(this.dir, 'state.json')
    this.stats = new Map()
    this.records = new Map()
    this.armed = new Set()
    this.inflight = new Set()
    this.autoEnabled = true
    this.limits = DEFAULT_LIMITS
    this.disposed = false
    this.recoveryTimeoutMs = recoveryTimeoutMs
  }

  // ---------------------------------------------------------------- lifecycle

  /** Register every host surface; returns the aggregate disposer. */
  start() {
    this.loadState()
    const cleanup = []
    const track = (disposer) => {
      if (typeof disposer === 'function') cleanup.push(disposer)
    }

    track(this.ctx.on('session/event', (session, event) => this.onEvent(session, event)))
    track(this.ctx.commands.register(this.commandDefinition()))
    track(this.ctx.tools.register(this.toolDefinition()))

    const projection = this.projectionDefinition()
    let projectionHandle
    void this.ctx.sessionProjections.register(projection).then(
      (handle) => {
        projectionHandle = handle
        if (this.disposed) void handle.dispose()
      },
      (error) => {
        this.log('warn', `projection registration failed: ${errorText(error)}`)
      },
    )

    void this.resumePending()

    return () => {
      this.disposed = true
      if (projectionHandle !== undefined) void projectionHandle.dispose()
      for (const dispose of cleanup.reverse()) {
        try {
          dispose()
        } catch (error) {
          this.log('warn', `dispose failed: ${errorText(error)}`)
        }
      }
      this.persist()
    }
  }

  log(level, message) {
    const logger = this.ctx.logger
    const write = logger?.[level]
    if (typeof write === 'function') write.call(logger, `[session-handoff] ${message}`)
  }

  // ------------------------------------------------------------------ storage

  /** Load bounded persisted state; a corrupt file is ignored, not fatal. */
  loadState() {
    try {
      const stat = fs.statSync(this.stateFile)
      if (stat.size > MAX_STATE_BYTES) throw new Error(`state file exceeds ${MAX_STATE_BYTES} bytes`)
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      if (parsed === null || typeof parsed !== 'object') return
      const config = parsed.config
      if (config !== null && typeof config === 'object') {
        this.limits = normalizeLimits(config.limits)
        this.autoEnabled = config.autoEnabled !== false
      }
      for (const record of Array.isArray(parsed.records) ? parsed.records : []) {
        if (record === null || typeof record !== 'object') continue
        if (typeof record.sessionId !== 'string' || typeof record.phase !== 'string') continue
        this.records.set(handoffKey(record.sessionId), record)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') this.log('warn', `state load failed: ${errorText(error)}`)
    }
  }

  /** Atomic, pruned, size-bounded state write. */
  persist() {
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      const records = [...this.records.values()]
      // Any assigned destination is a durable duplicate guard, including
      // completed and uncertain attempts. Keep it even above the record budget.
      const prunable = record => !record.targetSessionId && (record.phase === 'prompted' || record.phase === 'failed')
      const terminal = records.filter(prunable)
      const live = records.filter(record => !prunable(record))
      const remaining = Math.max(0, this.limits.maxRecords - live.length)
      const keep = [...live, ...(remaining > 0 ? terminal.slice(-remaining) : [])]
      const payload = JSON.stringify({
        version: 1,
        config: { autoEnabled: this.autoEnabled, limits: this.limits },
        records: keep,
      }, null, 0)
      if (Buffer.byteLength(payload, 'utf8') > MAX_STATE_BYTES) throw new Error('state file would exceed its reload limit')
      const temporary = `${this.stateFile}.tmp`
      fs.writeFileSync(temporary, payload, 'utf8')
      fs.renameSync(temporary, this.stateFile)
    } catch (error) {
      // Not swallowed: a caller that must not proceed without durable state
      // (creating the continuation session, for instance) has to see this.
      throw new Error(`session-handoff state write failed: ${errorText(error)}`)
    }
  }

  /** Confirm settings only after the write succeeds; keep memory and disk aligned. */
  setAutomatic(enabled) {
    if (enabled === this.autoEnabled) return;
    const previous = this.autoEnabled;
    this.autoEnabled = enabled;
    try {
      this.persist();
    } catch (error) {
      this.autoEnabled = previous;
      throw error;
    }
  }

  /** Persist a summary next to the state file and return its path. */
  writeSummary(sessionId, text) {
    fs.mkdirSync(path.join(this.dir, 'summaries'), { recursive: true })
    const file = path.join(this.dir, 'summaries', `${sessionId}-${stableHash(text)}.md`)
    const temporary = `${file}.tmp`
    fs.writeFileSync(temporary, text, 'utf8')
    fs.renameSync(temporary, file)
    return file
  }

  recordFor(sessionId, seed = {}) {
    const key = handoffKey(sessionId)
    const existing = this.records.get(key)
    if (existing !== undefined) return existing
    const record = createRecord({ sessionId, ...seed })
    this.records.set(key, record)
    return record
  }

  update(key, patch) {
    // A missing record is created on demand: every writer must be able to land
    // its first transition without a separate bootstrap call.
    let current = this.records.get(key)
    const previous = current
    if (current === undefined) {
      current = createRecord({ sessionId: key })
      this.records.set(key, current)
    }
    const next = advance(current, patch)
    this.records.set(key, next)
    try {
      this.persist()
    } catch (error) {
      // Keep memory consistent with disk when the durable write failed.
      if (previous === undefined) this.records.delete(key)
      else this.records.set(key, previous)
      throw error
    }
    return next
  }

  // ----------------------------------------------------------------- counting

  /** Full scan for a session (used by explicit user requests only). */
  scan(session) {
    const key = handoffKey(session.id)
    const cached = this.stats.get(key)
    if (cached !== undefined) return cached
    let events = []
    try {
      events = session.snapshotEvents()
    } catch (error) {
      this.log('warn', `event scan failed for ${session.id}: ${errorText(error)}`)
    }
    const result = countEvents(events, { autoProviders: this.limits.autoProviders })
    const stats = { ...result, lastSeq: session.seq ?? 0 }
    this.stats.set(key, stats)
    return stats
  }

  /** Incremental update from one live event (mirrors `core.countEvents`). */
  absorb(session, event) {
    const key = handoffKey(session.id)
    let stats = this.stats.get(key)
    if (stats === undefined) {
      // The listener runs post-commit, so a fresh scan already contains this
      // event: folding it again would count every first event twice.
      stats = this.scan(session)
      return stats
    }
    const data = event?.data
    if (data === null || typeof data !== 'object') return stats
    let next = { ...stats }
    const credit = (name) => {
      if ((next.pending ?? 0) === 0) return
      if (typeof name === 'string' && name !== '') {
        next.attributed = { ...(next.attributed ?? {}), [name]: ((next.attributed ?? {})[name] ?? 0) + next.pending }
      }
      next.pending = 0
    }
    switch (event.type) {
      case 'turn/start':
        next.counts = { ...stats.counts, turns: stats.counts.turns + 1 }
        break
      case 'turn/end': {
        const reason = data.reason
        const kind = reason !== null && typeof reason === 'object' ? reason.kind : reason
        if (kind === 'error' || kind === 'aborted' || kind === 'blocked' || kind === 'max-tokens') {
          const message = reason !== null && typeof reason === 'object' && reason.error !== undefined
            ? String(reason.error?.message ?? reason.error?.code ?? kind)
            : String(kind)
          next.counts = { ...stats.counts, errors: stats.counts.errors + 1 }
          next.lastError = { kind, message: truncate(message, 600), seq: event.seq }
          if (kind === 'error' && message.includes('session_turn_limit_exceeded')) {
            next.turnLimitError = next.lastError
          }
        }
        credit(stats.provider)
        break
      }
      case 'step/start':
      case 'llm/retry-started':
        next.counts = {
          ...stats.counts,
          steps: event.type === 'step/start' ? stats.counts.steps + 1 : stats.counts.steps,
          requests: stats.counts.requests + 1,
        }
        next.pending = (stats.pending ?? 0) + 1
        break
      case 'tool/call':
        next.counts = { ...stats.counts, toolCalls: stats.counts.toolCalls + 1 }
        break
      case 'request/context':
      case 'model/selection':
        if (typeof data.provider === 'string') {
          next.provider = data.provider
          credit(data.provider)
        }
        if (typeof data.model === 'string') next.model = data.model
        if (Number.isFinite(data.contextWindow) && data.contextWindow > 0) next.contextWindow = data.contextWindow
        break
      case 'assistant/message': {
        const usage = data.usage
        if (usage !== null && typeof usage === 'object') {
          const total = Number(usage.inputTokens ?? 0) + Number(usage.cacheReadTokens ?? 0)
            + Number(usage.cacheWriteTokens ?? 0)
          // Current pressure, not the historical maximum.
          if (Number.isFinite(total) && total >= 0) next.contextTokens = total
        }
        break
      }
      default:
        return stats
    }
    next.counts = {
      ...next.counts,
      xinchiRequests: autoRequestCount(next.attributed, next.pending, next.provider, this.limits.autoProviders),
    }
    next.lastSeq = event.seq ?? stats.lastSeq
    this.stats.set(key, next)
    return next
  }

  /** `{ counts, contextRatio, limits, autoEnabled }` for result rendering. */
  statusOf(session) {
    const stats = this.scan(session)
    const view = assess({
      counts: stats.counts,
      contextTokens: stats.contextTokens,
      contextWindow: stats.contextWindow,
      limits: this.limits,
      hasSummary: hasSummary(this.records.get(handoffKey(session.id))),
    })
    return { stats, view, counts: stats.counts, contextRatio: view.contextRatio }
  }

  // ------------------------------------------------------------------- events

  onEvent(session, event) {
    if (this.disposed) return
    if (event?.type === 'session/end-seed') return
    const autoBefore = this.stats.get(handoffKey(session.id))?.counts.xinchiRequests ?? 0
    const stats = this.absorb(session, event)
    // A session is armed only once a request has actually been credited to an
    // automatic provider — installing the plugin can never arm an old session.
    if ((stats.counts.xinchiRequests ?? 0) > autoBefore) this.armed.add(handoffKey(session.id))
    if (event.type === 'request/context' || event.type === 'model/selection') {
      this.evaluate(session, stats, 'attribution')
      return
    }
    if (event.type === 'step/start' || event.type === 'llm/retry-started') {
      this.evaluate(session, stats, 'request')
      return
    }
    if (event.type === 'turn/end') {
      const reason = event.data?.reason
      // A historical Xinchi failure must never trigger a handoff on a later
      // successful turn, another provider, or while automatic handoff is off.
      const exhaustedNow = reason?.kind === 'error'
        && JSON.stringify(reason).includes('session_turn_limit_exceeded')
      if (this.autoEnabled === true && isAutoProvider(stats.provider, this.limits) && exhaustedNow) {
        void this.limitFallback(session, stats)
      } else {
        this.evaluate(session, stats, 'turn-end')
        void this.deliverWhenIdle(session)
      }
    }
  }

  /** Apply thresholds for a session that received at least one live request. */
  evaluate(session, stats, source) {
    const key = handoffKey(session.id)
    if (!this.armed.has(key)) return
    const record = this.records.get(key)
    if (record !== undefined && (record.phase === 'prompted' || record.phase === 'failed')) return
    if (!isAutoProvider(stats.provider, this.limits) || this.autoEnabled !== true) {
      return
    }
    if (hasSummary(record)) return
    // The upstream ceiling counts the provider's own requests for this
    // conversation, so the gate is that counter — not the global one.
    const auto = autoRequestCount(stats.attributed, stats.pending, stats.provider, this.limits.autoProviders)
    if (auto >= this.limits.forceLocal) {
      // Hand off before the cap: summary locally, stop the old route, continue elsewhere.
      void this.limitFallback(session, stats, `auto protection at ${auto}/${this.limits.limit} requests`, true)
      return
    }
    if (auto >= this.limits.prepare) this.askForSummary(session, stats, source, auto)
  }

  /** Abort the in-flight turn so the old route spends no further request. */
  stopOldRoute(session, why) {
    const agent = this.ctx.agents.get(session.id)
    if (agent === undefined) return
    try {
      agent.cancel({ kind: 'hook', reason: `session-handoff: ${why}` }, { keepInbox: false })
      this.log('info', `old route stopped for ${session.id} (${why})`)
    } catch (error) {
      this.log('warn', `old route stop failed: ${errorText(error)}`)
    }
  }

  /** Ask the live agent to submit a structured summary through the tool. */
  askForSummary(session, stats, source, auto) {
    const key = handoffKey(session.id)
    const current = this.recordFor(session.id, {
      provider: stats.provider,
      model: stats.model,
      requestId: randomUUID(),
    })
    if (hasSummary(current) || current.phase === 'created' || current.phase === 'attached') return
    if ((current.attempts ?? 0) >= MAX_SUMMARY_ATTEMPTS) return
    // One request may be evaluated twice (request open + attribution); ask once.
    const requests = stats.counts.requests
    if ((current.lastAskedAt ?? 0) >= requests) return
    const agent = this.ctx.agents.get(session.id)
    if (agent === undefined) return
    const record = this.update(key, {
      attempts: (current.attempts ?? 0) + 1,
      lastAskedAt: requests,
      phase: current.phase === 'idle' ? 'warned' : current.phase,
      provider: stats.provider ?? current.provider,
      model: stats.model ?? current.model,
    })
    if (record === undefined) return
    const text = [
      `[session-handoff] ${auto}/${this.limits.limit} requests from this provider in this session; the upstream per-session ceiling is close.`,
      `Call the \`${TOOL_NAME}\` tool now with action="prepare" and a complete structured summary of this work:`,
      'the original goal, decisions taken with their reasons, files touched with paths, measurements,',
      'what is still open, and the exact next step for a fresh session. Do not start new work.',
      `(source: ${source})`,
    ].join('\n')
    try {
      agent.followup(userMessage(text))
      this.log('info', `summary requested for ${session.id} at ${requests} requests`)
    } catch (error) {
      this.log('warn', `summary request rejected: ${errorText(error)}`)
    }
  }

  /** Local-only summary (no model request) for the exhausted or stop-threshold case. */
  async limitFallback(session, stats, why = 'upstream turn limit reported', stopRoute = false) {
    const key = handoffKey(session.id)
    const record = this.recordFor(session.id, { provider: stats.provider, model: stats.model })
    if (record.phase === 'saved') return
    // A late provider error or repeated local command must not replace a
    // reserved destination with another launch, even after an uncertain reply.
    if (record.targetSessionId || record.phase === 'prompted') {
      await this.deliverWhenIdle(session, this.recoveryTimeoutMs)
      return
    }
    if (hasSummary(record) && record.local !== true) {
      // A model-authored summary already exists; it is better than the local one.
      await this.deliverWhenIdle(session)
      return
    }
    const text = this.localSummary(session, stats, why)
    let summaryPath = null
    try {
      summaryPath = this.writeSummary(session.id, text)
    } catch (error) {
      this.fail(key, new Error(`summary write failed: ${errorText(error)}`))
      return
    }
    this.update(key, {
      phase: 'local',
      local: true,
      summary: text,
      summaryPath,
      provider: stats.provider ?? record.provider,
      model: stats.model ?? record.model,
      requestId: record.requestId ?? randomUUID(),
      error: stats.turnLimitError ?? null,
    })
    this.log('info', `local fallback summary stored for ${session.id} (${why})`)
    if (stopRoute) this.stopOldRoute(session, why)
    await this.deliverWhenIdle(session, this.recoveryTimeoutMs)
  }

  /** Bounded local extraction of progress from the session log. */
  localSummary(session, stats, why) {
    const buffer = new RecoveryText()
    const warnings = []
    // Derived history omits nodes replaced by compaction. Read only the original
    // goal and latest existing summary from the append-only log as well.
    try {
      let first = ''
      for (const event of session.snapshotEvents()) {
        if (!first && event?.type === 'user/message') first = textOf(event.data?.content)
        if (event?.type === 'compaction/summary') buffer.add('user',textOf(event.data?.summary),true)
      }
      if (first) buffer.add('user',first)
    } catch (error) { warnings.push('部分历史记录不可用；目标以现有消息为准') }
    try {
      const messages = session.deriveMessages()
      for (const message of Array.isArray(messages) ? messages : []) {
        if (!['user','assistant','tool'].includes(message?.role)) continue
        buffer.add(message.role, textOf(message.content), message.isCompactSummary === true)
      }
    } catch (error) {
      warnings.push(`部分记录未能读取：${errorText(error)}`)
    }
    if (stats.lastError) warnings.push(`最后错误：${stats.lastError.message}`)
    return buffer.summary({ platform:'DeepSeek Harness', sessionId:String(session.id), cwd:session.header?.cwd ?? '（原记录未提供；接手后核对）', note:why, warnings })
  }

  // ----------------------------------------------------------------- delivery

  /**
   * Queue a delivery without awaiting it. A tool call runs inside the turn it
   * must end, so `whenIdle()` there would wait for itself; the caller ends the
   * turn (`concludeTurn`) and this timer delivers afterwards.
   */
  schedule(session) {
    const key = handoffKey(session.id)
    if (this.inflight.has(key)) return false
    const timer = setTimeout(() => { void this.deliverWhenIdle(session) }, 0)
    timer.unref?.()
    return true
  }

  /** Wait for the current turn (and its tool batch) to finish, then deliver. */
  async deliverWhenIdle(session, timeoutMs) {
    const key = handoffKey(session.id)
    const record = this.records.get(key)
    if (!isDeliverable(record)) return
    if (this.inflight.has(key)) return
    this.inflight.add(key)
    try {
      const agent = this.ctx.agents.get(session.id)
      if (agent !== undefined) {
        let timer
        try {
          if (timeoutMs === undefined) await agent.whenIdle()
          else await Promise.race([
            Promise.resolve().then(() => agent.whenIdle()),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('旧会话尚未停止，交接文档已保存。请停止旧运行后重试；尚未创建新会话。')), timeoutMs) }),
          ])
        } catch (error) {
          if (timeoutMs !== undefined) throw error
          this.log('warn', `waitIdle failed: ${errorText(error)}`)
        } finally {
          clearTimeout(timer)
        }
      }
      const latest = this.records.get(key)
      if (latest?.manualRecovery === true && latest.phase === 'local') {
        const summary = this.localSummary(session, this.scan(session), latest.note)
        const summaryPath = this.writeSummary(session.id, summary)
        this.update(key, { summary, summaryPath })
      }
      await this.deliver(key)
    } catch (error) {
      this.fail(key, error)
    } finally {
      this.inflight.delete(key)
    }
  }

  /** Idempotent create → attach → prompt, resuming from the persisted phase. */
  async deliver(key) {
    let record = this.records.get(key)
    if (!isDeliverable(record)) return record
    const sourceSession = this.liveSession(record.sessionId)
    if (sourceSession === undefined) {
      this.log('warn', `source session ${record.sessionId} is not live; deferring delivery`)
      return record
    }

    // 1. Target session: reuse the recorded one, else create exactly one.
    let target = record.targetSessionId === null ? undefined : this.liveSession(record.targetSessionId)
    if (record.phase === 'prompted' && target !== undefined) {
      const seen = this.requestIdSeen(target, record.requestId)
      return this.update(key, seen ? { phase: 'prompted' } : { phase: 'attached' })
    }
    if (record.phase === 'prepared' || record.phase === 'local') {
      target = await this.createTarget(sourceSession)
      record = this.update(key, { phase: 'created', targetSessionId: target.id }) ?? record
    }
    if (target === undefined) return record

    // 2. Workspace attachment is best-effort: a missing registry must not fail the handoff.
    if (record.phase === 'created') {
      await this.attachWorkspace(sourceSession, target)
      record = this.update(key, { phase: 'attached' }) ?? record
    }

    // 3. Prompt once, guarded by the request-id marker.
    if (this.requestIdSeen(target, record.requestId)) {
      return this.update(key, { phase: 'prompted', attempts: (record.attempts ?? 0) + 1 })
    }
    const promptText = this.continuationPrompt(record)
    let agent = this.ctx.agents.get(target.id)
    if (agent === undefined) {
      // The session exists on disk; resume it rather than minting a duplicate.
      const resumed = await this.ctx.agents.resume?.({ resumeSessionId: target.id })
      agent = resumed?.agent
    }
    if (agent === undefined) throw new Error(`continuation session ${target.id} has no agent`)
    this.nameTarget(target, record)
    agent.followup(userMessage(promptText))
    return this.update(key, { phase: 'prompted', attempts: (record.attempts ?? 0) + 1 })
  }

  /** The single continuation prompt; the marker makes re-delivery detectable. */
  continuationPrompt(record) {
    return buildContinuationPrompt(record)
  }

  /** Pin the receiving title through the host API, before automatic naming starts. */
  nameTarget(target, record) {
    const title = handoffTitle(record)
    try {
      const titles = this.ctx.get?.('sessionTitle') ?? this.ctx.sessionTitle
      if (typeof titles?.rename === 'function') {
        titles.rename(target, title)
        return
      }
    } catch (error) {
      this.log('warn', `target title service failed: ${errorText(error)}`)
    }
    try {
      if (typeof target.append === 'function') {
        // The public event is also supported by hosts without a title service.
        target.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
        return
      }
      this.log('warn', 'target title API unavailable; the continuation prompt retains the handoff title')
    } catch (error) {
      // Naming must not discard an already-created receiving session.
      this.log('warn', `target title event failed: ${errorText(error)}`)
    }
  }

  /** Create the continuation session (one per handoff record). */
  async createTarget(sourceSession) {
    const sessionId = `session-${randomUUID()}`
    const cwd = sourceSession.header?.cwd
    // `meta.agentPreset` is only durable metadata: the preset's tools and prompt
    // sections are installed by `setup` -> `agentPresets.mount`, exactly as
    // `ApiSessionAgentController.composeAgent` does for a UI-created session.
    const agentPreset = await this.inheritPreset(sourceSession)
    const route = await this.inheritRoute(sourceSession)
    // Persist the id before creating, so a crash cannot mint a second one.
    this.update(handoffKey(sourceSession.id), { phase: 'created', targetSessionId: sessionId })
    try {
      const meta = {
        ...cwd === undefined ? {} : { cwd },
        ...agentPreset === undefined ? {} : { agentPreset },
      }
      const presets = this.ctx.get?.('agentPresets')
      const setup = agentPreset === undefined || presets === undefined
        ? undefined
        : async (agentCtx) => { await presets.mount(agentCtx, agentPreset) }
      const created = await this.ctx.agents.create({
        sessionId,
        meta,
        ...route === undefined ? {} : { agentOptions: route },
        ...setup === undefined ? {} : { setup },
      })
      // Root-cause the route on the new session without touching the global
      // default: only this conversation continues on the inherited model.
      if (route !== undefined) {
        try {
          created.agent.model?.select?.(route)
        } catch (error) {
          this.log('warn', `target model select failed: ${errorText(error)}`)
        }
      }
      return created.agent.session
    } catch (error) {
      this.log('warn', `target creation failed (${sessionId}): ${errorText(error)}`)
      // A rejected response can arrive after the host created the reserved ID.
      // Keep that identity for inspection instead of allowing a duplicate launch.
      this.update(handoffKey(sourceSession.id), { phase: 'failed', targetSessionId: sessionId, error: errorText(error) })
      throw error
    }
  }

  /** The preset that shaped the source agent, resolved to a mountable id. */
  async inheritPreset(sourceSession) {
    const presets = this.ctx.get?.('agentPresets')
    if (presets === undefined) return undefined
    let requested
    try {
      requested = presets.presetForSession?.(sourceSession)
    } catch (error) {
      this.log('warn', `preset lookup failed: ${errorText(error)}`)
    }
    if (requested === undefined || requested === null) requested = sourceSession.header?.agentPreset
    if (requested === undefined || requested === null) return undefined
    try {
      return (await presets.resolve(requested)).id
    } catch (error) {
      this.log('warn', `preset resolve failed, keeping id: ${errorText(error)}`)
      return requested
    }
  }

  /**
   * The source conversation's exact route, validated against the model's
   * capability so an undeclared effort rejects here instead of mid-turn.
   * `resolveCallConfig` also materializes adapter defaults.
   */
  async inheritRoute(sourceSession) {
    const agent = this.ctx.agents.get(sourceSession.id)
    const selection = agent?.model?.current?.()
    if (selection === undefined || selection === null) return undefined
    const proposed = {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
    }
    try {
      const resolved = await this.ctx.llm.resolveCallConfig(proposed)
      return {
        provider: resolved.provider ?? proposed.provider,
        model: resolved.model ?? proposed.model,
        ...resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort },
      }
    } catch (error) {
      // A route that no longer validates still beats silently switching model.
      this.log('warn', `route validation failed, inheriting raw selection: ${errorText(error)}`)
      return proposed
    }
  }

  /** Attach the continuation session to the workspace that owns the source. */
  async attachWorkspace(sourceSession, target) {
    const registry = this.ctx.get?.('workspaceRegistry') ?? this.ctx.workspaceRegistry
    if (registry === undefined || typeof registry.list !== 'function') return
    try {
      const workspaces = registry.list()
      // Membership is an exact id lookup on each workspace's `sessionIds`; a
      // workspace whose path equals the session cwd is the documented fallback.
      const cwd = sourceSession.header?.cwd
      const owner = workspaces.find(workspace => Array.from(workspace.sessionIds ?? []).includes(sourceSession.id))
        ?? (cwd === undefined ? undefined : workspaces.find(workspace => workspace.path === cwd))
      if (owner === undefined || typeof owner.attachSession !== 'function') {
        this.log('warn', `no workspace owns ${sourceSession.id}; continuation stays unattached`)
        return
      }
      await owner.attachSession(target.id)
    } catch (error) {
      this.log('warn', `workspace attach skipped: ${errorText(error)}`)
    }
  }

  /** Whether a user message carrying our marker already exists in the target log. */
  requestIdSeen(session, requestId) {
    if (typeof requestId !== 'string' || requestId === '') return false
    let events = []
    try {
      events = session.snapshotEvents()
    } catch (error) {
      this.log('warn', `marker scan failed: ${errorText(error)}`)
      return false
    }
    for (const event of events) {
      if (event?.type !== 'user/message') continue
      const text = JSON.stringify(event.data?.content ?? '')
      if (text.includes(`${REQUEST_MARKER}: ${requestId}`)) return true
    }
    return false
  }

  liveSession(sessionId) {
    const live = this.ctx.sessions.get(sessionId)
    return live === undefined ? undefined : live
  }

  fail(key, error) {
    const text = errorText(error)
    this.log('warn', `handoff failed for ${key}: ${text}`)
    this.update(key, { phase: 'failed', error: text })
  }

  /** Resume records that were mid-flight when the host stopped. */
  async resumePending() {
    // Recovery is best-effort: an unwritable state file must not abort plugin
    // activation. Mutations that gate a real side effect still throw.
    try {
      await this.resumePendingRecords()
    } catch (error) {
      this.log('warn', `pending handoff resume skipped: ${errorText(error)}`)
    }
  }

  async resumePendingRecords() {
    for (const [key, record] of this.records) {
      if (!isDeliverable(record)) continue
      const next = planNext(record, {
        targetExists: record.targetSessionId !== null && this.liveSession(record.targetSessionId) !== undefined,
        requestIdSeen: record.targetSessionId !== null
          ? this.requestIdSeen(this.liveSession(record.targetSessionId) ?? { snapshotEvents: () => [] }, record.requestId)
          : false,
        armed: this.armed.has(key),
      })
      if (next.kind === 'done') {
        this.records.set(key, advance(record, { phase: 'prompted' }))
        continue
      }
      if (next.kind === 'prompt' || next.kind === 'attach' || next.kind === 'deliver' || next.kind === 'verify') {
        const session = this.liveSession(record.sessionId)
        if (session !== undefined) void this.deliverWhenIdle(session)
      }
    }
    this.persist()
  }

  // ------------------------------------------------------------------ actions

  /** Command-only recovery avoids calling the unresponsive source model. */
  async action(action, session, input = {}) {
    if (action === 'list') return this.selectionService().list(session)
    if (action === 'choose') return this.selectionService().choose(session, { selection: input.selection, snapshotId: input.snapshotId })
    const key = handoffKey(session.id)
    const stats = this.stats.get(key) ?? this.scan(session)
    switch (action) {
      case 'status': {
        const automatic = readAutomatic(input.automatic)
        if (automatic !== undefined && automatic !== this.autoEnabled) {
          this.setAutomatic(automatic)
        }
        if (input.automatic !== undefined && automatic === undefined) {
          return { ...this.render(session, stats), ok: false, error: 'automatic must be true/false or "on"/"off"' }
        }
        // Reading status must not start work or spend a model request.
        if (automatic === true) this.evaluate(session, stats, 'status')
        return this.render(session, stats)
      }
      case 'automatic': {
        const automatic = readAutomatic(input.automatic)
        if (automatic === undefined) {
          return { ...this.render(session, stats), ok: false, error: 'automatic must be true/false or "on"/"off"' }
        }
        this.setAutomatic(automatic)
        return this.render(session, stats)
      }
      case 'recover': {
        const existing = this.records.get(key)
        if (existing?.phase === 'prompted') return this.render(session, stats)
        if (this.inflight.has(key)) return { ...this.render(session, stats), queued: true }
        // Once a target exists, preserve its durable identity and delivery state.
        if (existing?.targetSessionId) {
          if (existing.phase === 'failed') return this.render(session, stats)
          await this.deliverWhenIdle(session, this.recoveryTimeoutMs)
          return this.render(session, stats)
        }
        const note = typeof input.note === 'string' ? truncate(input.note, 2000) : 'requested by user'
        const summary = this.localSummary(session, stats, note)
        let summaryPath
        try { summaryPath = this.writeSummary(session.id, summary) }
        catch (error) {
          this.fail(key, new Error(`summary write failed: ${errorText(error)}`))
          return this.render(session, stats)
        }
        this.update(key, {
          phase: 'local', local: true, summary, summaryPath, note, manualRecovery:true,
          provider: stats.provider ?? null, model: stats.model ?? null,
          requestId: existing?.requestId ?? randomUUID(), error: null,
        })
        this.stopOldRoute(session, 'user requested local recovery')
        await this.deliverWhenIdle(session, this.recoveryTimeoutMs)
        return this.render(session, stats)
      }
      case 'save': {
        const existing = this.records.get(key)
        if (this.inflight.has(key)) return { ...this.render(session, stats), queued:true }
        const note = typeof input.note === 'string' ? truncate(input.note,2000) : ''
        const summary = this.localSummary(session,stats,note)
        const summaryPath = this.writeSummary(session.id,summary)
        if (existing?.targetSessionId) this.update(key,{savedSummaryPath:summaryPath})
        else this.update(key,{phase:'saved',local:true,summary,summaryPath,note,error:null,requestId:existing?.requestId??randomUUID()})
        return this.render(session,stats)
      }
      case 'prepare': {
        const existing = this.records.get(key)
        if (existing?.targetSessionId || existing?.phase === 'prompted') return this.render(session, stats)
        const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
        if (summary === '') {
          // No model-authored text yet: ask the model (or leave the record unchanged).
          const current = this.records.get(key) ?? this.recordFor(session.id, {
            provider: stats.provider,
            model: stats.model,
            requestId: randomUUID(),
          })
          if (hasSummary(current)) return this.render(session, stats)
          this.askForSummary(session, stats, 'tool prepare')
          return this.render(session, stats)
        }
        const text = truncate(summary, this.limits.summaryMaxChars)
        let summaryPath = null
        try {
          summaryPath = this.writeSummary(session.id, text)
        } catch (error) {
          // A summary that is not durable must not be delivered: the new session
          // would start from a prompt whose authoritative record is missing.
          const message = `summary write failed: ${errorText(error)}`
          this.update(key, { phase: 'failed', error: message })
          return { ...this.render(session, stats), ok: false, error: message }
        }
        this.update(key, {
          phase: 'prepared',
          local: false,
          summary: text,
          summaryPath,
          note: typeof input.note === 'string' ? truncate(input.note, 2000) : null,
          provider: stats.provider ?? null,
          model: stats.model ?? null,
          requestId: this.records.get(key)?.requestId ?? randomUUID(),
          error: null,
        })
        this.schedule(session)
        return this.render(session, stats)
      }
      case 'local': {
        await this.limitFallback(session, stats, typeof input.note === 'string' ? input.note : 'requested by user')
        return this.render(session, stats)
      }
      case 'start': {
        const record = this.records.get(key)
        if (record?.phase === 'saved') return this.action('recover',session,input)
        if (!hasSummary(record)) {
          await this.limitFallback(session, stats, 'start without a stored summary')
          return this.render(session, stats)
        }
        // Never await here: `start` is reachable from a tool that must return
        // before the turn ends. The delivery continues in the background.
        this.schedule(session)
        return { ...this.render(session, stats), queued: true }
      }
      case 'later': {
        this.recordFor(session.id, { provider: stats.provider, model: stats.model })
        this.update(key, {
          phase: 'deferred',
          note: typeof input.note === 'string' ? truncate(input.note, 2000) : null,
        })
        return this.render(session, stats)
      }
      default:
        return {
          ...this.render(session, stats),
          ok: false,
          error: `unknown action "${action}" (use status, prepare, recover, save, local, start, later)`,
        }
    }
  }

  /** Contract result object, exactly the keys agreed with the integrator. */
  render(session, stats) {
    const record = this.records.get(handoffKey(session.id)) ?? null
    const view = assess({
      counts: stats.counts,
      contextTokens: stats.contextTokens,
      contextWindow: stats.contextWindow,
      limits: this.limits,
      hasSummary: hasSummary(record),
    })
    return resultOf(record, {
      counts: stats.counts,
      contextRatio: view.contextRatio,
      limits: this.limits,
      autoEnabled: this.autoEnabled,
    })
  }

  // -------------------------------------------------------------- definitions

  selectionService() {
    const directory = path.join(this.dir, 'picker')
    if (this.picker?.directory !== directory) this.picker = new DshPicker(this.ctx, { directory, rename: (target, record) => this.nameTarget(target, record) })
    return this.picker
  }

  commandDefinition() {
    return {
      name: COMMAND_NAME,
      description: 'List all unarchived chats; /handoff N continues the selected source in this chat. Explicit recover/save retain their original behavior.',
      input: { hint: '[N | list | recover <note> | save <note> | status | automatic on/off]' },
      handler: async (invocation) => {
        const session = invocation?.agent?.session
        if (session === undefined) {
          return { kind: 'error', text: JSON.stringify({ ok: false, error: 'command has no agent session' }) }
        }
        try {
          const parsed = this.parseCommandInput(invocation.rawInput)
          const result = await this.action(parsed.action, session, parsed)
          return { kind: result.ok === false ? 'error' : 'success', text: result.text ?? JSON.stringify(result) }
        } catch (error) {
          return { kind: 'error', text: JSON.stringify({ ok: false, error: errorText(error) }) }
        }
      },
    }
  }

  /** Bare `/handoff` lists fixed choices; numeric input continues in this chat. */
  parseCommandInput(rawInput) {
    const raw = typeof rawInput === 'string' ? rawInput.trim() : ''
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw)
        if (parsed !== null && typeof parsed === 'object' && typeof parsed.action === 'string') return parsed
      } catch {
        // Fall through to the word form.
      }
    }
    const [head, ...rest] = raw.split(/\s+/).filter(part => part !== '')
    if (head === undefined) return { action: 'list' }
    if (/^[1-9]\d*$/.test(head) && rest.length === 0) return { action: 'choose', selection: head }
    if (head === 'choose' && rest.length === 1 && /^[1-9]\d*$/.test(rest[0])) return { action: 'choose', selection: rest[0] }
    if (!['list', 'status', 'prepare', 'recover', 'save', 'local', 'start', 'later', 'automatic'].includes(head)) {
      throw new Error('Unknown handoff action. Use /handoff to list, /handoff N to continue in this chat, or /handoff recover for a new destination.')
    }
    const action = head
    const tail = rest.join(' ').trim()
    if (tail === '') return { action }
    if (action === 'automatic' || /^(on|off|true|false)$/i.test(tail)) {
      return { action: action === 'automatic' ? 'automatic' : action, automatic: tail }
    }
    // A long tail on `prepare` is treated as the summary body itself.
    if (action === 'prepare' && tail.length > 200) return { action, summary: tail }
    return { action, note: tail }
  }

  toolDefinition() {
    return {
      name: TOOL_NAME,
      description: [
        'For /handoff or a request to choose a previous chat, action="list" lists all unarchived',
        'chats with fixed numbers. When the user explicitly says continue number N, use',
        'action="choose", selection="N" (and the displayed snapshotId when available). Do not',
        'call list again before choosing: choose reads the saved snapshot for the current chat.',
        'A choose result contains an inline prompt to continue directly in this current chat;',
        'do not send another followup, open a new chat, or call complete for that selection.',
        'Record a structured session handoff before this conversation reaches the upstream',
        'per-session request limit. Use action="status" to read the counters, action="prepare"',
        'with a complete summary to store it, and action="complete" to create the continuation',
        'session immediately. The summary must be self-contained: goal, decisions and reasons,',
        'files and paths, measurements, open items, and the exact next step.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'choose', 'status', 'prepare', 'complete'] },
          selection: { type: 'string', description: 'The positive numbered source explicitly selected by the user from the saved list.' },
          snapshotId: { type: 'string', description: 'Optional fixed snapshot ID returned by list in this receiving chat.' },
          automatic: { type: 'boolean', description: 'Optional: enable or disable the automatic xinchi handoff.' },
          summary: { type: 'string', description: 'Complete structured handoff summary (markdown).' },
          note: { type: 'string', description: 'Optional short operator note.' },
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 60000,
      execute: async (args, exec) => {
        const session = exec?.agent?.session
        if (session === undefined) {
          return { ok: false, phase: 'idle', error: 'tool called without an agent session' }
        }
        const requested = typeof args?.action === 'string' ? args.action : 'status'
        const action = requested === 'complete' ? 'start' : requested
        try {
          if (action === 'choose') return await this.selectionService().choose(session, { selection: args.selection, snapshotId: args.snapshotId, deliver: false })
          const result = await this.action(action, session, {
            summary: args?.summary,
            note: args?.note,
            automatic: args?.automatic,
          })
          if (action === 'start' && result?.ok !== false) {
            // End this turn so no further request is spent on the old route; the
            // queued delivery runs right after the tool batch settles.
            try {
              exec?.concludeTurn?.()
            } catch (error) {
              this.log('warn', `concludeTurn failed: ${errorText(error)}`)
            }
          }
          return result
        } catch (error) {
          return { ok: false, phase: this.records.get(handoffKey(session.id))?.phase ?? 'idle', error: errorText(error) }
        }
      },
    }
  }

  projectionDefinition() {
    return {
      key: PROJECTION_KEY,
      stateVersion: 1,
      stateSchema: PASSTHROUGH_SCHEMA,
      init: () => ({
        turns: 0,
        steps: 0,
        requests: 0,
        toolCalls: 0,
        pending: 0,
        attributed: {},
        contextTokens: 0,
        contextWindow: null,
        contextRatio: null,
        provider: null,
      }),
      apply: foldHealth,
      wire: {
        viewSchema: PASSTHROUGH_SCHEMA,
        // Event-derived counters only. Persisted settings/record data come from
        // the status command; clients must merge that reply with this projection.
        // Same shape as the command/tool JSON so one client renderer serves
        // both: phase here is derived from the log, the record phase wins in JSON.
        view: (state) => {
          const limits = this.limits
          const xinchiRequests = autoRequestCount(state.attributed, state.pending, state.provider, limits.autoProviders)
          const global = state.requests
          return {
            phase: assess({ counts: { xinchiRequests }, limits }).phase,
            counters: {
              turns: state.turns,
              steps: state.steps,
              requests: global,
              xinchiRequests,
              toolCalls: state.toolCalls,
              contextRatio: state.contextRatio,
              provider: state.provider,
            },
            thresholds: {
              warn: limits.warn,
              prepare: limits.prepare,
              forceLocal: limits.forceLocal,
              stop: limits.stop,
              limit: limits.limit,
            },
          }
        },
      },
    }
  }
}

/**
 * Plugin entry point.
 * @param ctx - host context with `sessions`, `agents`, `commands`, `tools`, `sessionProjections`.
 */
export function apply(ctx) {
  const hub = new HandoffHub(ctx)
  ctx.effect(() => {
    const dispose = hub.start()
    return dispose
  }, 'session-handoff lifecycle')
}

export { HandoffHub, emptyCounts, countEvents }
