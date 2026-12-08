/** DSH event grammar and provider attribution; never used by CLI adapters. */
import { DEFAULT_LIMITS } from './policy.mjs'
import { truncate } from '../../shared/core.mjs'

/**
 * Sum the requests attributed to the configured automatic providers, plus the
 * still-unattributed tail when the current provider already qualifies.
 * @param attributed - `{provider: count}` map built by `countEvents`.
 * @param pending - requests opened but not yet attributed to a provider.
 * @param provider - last known provider.
 * @param autoProviders - providers allowed to run automatically.
 */
export function autoRequestCount(attributed, pending, provider, autoProviders = DEFAULT_LIMITS.autoProviders) {
  let total = 0
  for (const [name, count] of Object.entries(attributed ?? {})) {
    if (autoProviders.includes(name) && Number.isFinite(count)) total += count
  }
  if (pending > 0 && typeof provider === 'string' && autoProviders.includes(provider)) total += pending
  return total
}

/** A zeroed counter bundle. */
export function emptyCounts() {
  return { turns: 0, steps: 0, requests: 0, xinchiRequests: 0, toolCalls: 0, errors: 0 }
}

/**
 * Fold a session event log into counters, model identity, and context pressure.
 *
 * Provider attribution is deferred, never assumed at `step/start` time: a
 * request is opened as *pending* and is credited to a provider only when the
 * next `request/context` (or `model/selection`) proves which model served it —
 * the first request of a session and every model switch therefore land on the
 * right provider instead of inheriting the previous one. Anything still pending
 * when the turn ends is credited to the last known provider so nothing is lost.
 *
 * @param events - `SessionEvent[]` (or any iterable) in log order.
 * @param options - `autoProviders` plus an optional `maxEvents` scan cap.
 * @returns counters, attribution, provider/model identity, and pressure samples.
 */
export function countEvents(events, options = {}) {
  const autoProviders = Array.isArray(options.autoProviders) ? options.autoProviders : DEFAULT_LIMITS.autoProviders
  const counts = emptyCounts()
  const attributed = {}
  let pending = 0
  let provider
  let model
  let contextWindow
  let contextTokens = 0
  let lastError = null
  let turnLimitError = null
  let seen = 0
  const cap = Number.isFinite(options.maxEvents) && options.maxEvents > 0 ? options.maxEvents : 400000

  const credit = (name) => {
    if (pending === 0) return
    if (typeof name === 'string' && name !== '') attributed[name] = (attributed[name] ?? 0) + pending
    pending = 0
  }
  const finish = (truncatedScan) => {
    counts.xinchiRequests = autoRequestCount(attributed, pending, provider, autoProviders)
    return { counts, attributed, pending, provider, model, contextTokens, contextWindow, lastError, turnLimitError, truncatedScan }
  }

  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (++seen > cap) return finish(true)
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    switch (event.type) {
      case 'turn/start':
        counts.turns += 1
        break
      case 'turn/end': {
        const reason = data.reason
        const kind = reason !== null && typeof reason === 'object' ? reason.kind : reason
        if (kind === 'error' || kind === 'aborted' || kind === 'blocked' || kind === 'max-tokens') {
          counts.errors += 1
          lastError = describeTurnError(reason, event.seq)
          if (kind === 'error' && JSON.stringify(reason ?? '').includes('session_turn_limit_exceeded')) {
            turnLimitError = lastError
          }
        }
        // Nothing may stay unattributed past a turn boundary.
        credit(provider)
        break
      }
      case 'step/start':
        counts.steps += 1
        counts.requests += 1
        pending += 1
        break
      case 'llm/retry-started':
        // Same attempt line, a new model call: it must be counted.
        counts.requests += 1
        pending += 1
        break
      case 'tool/call':
        counts.toolCalls += 1
        break
      case 'request/context':
      case 'model/selection':
        // Both carry the model that actually serves the following request.
        if (typeof data.provider === 'string') {
          provider = data.provider
          credit(provider)
        }
        if (typeof data.model === 'string') model = data.model
        if (Number.isFinite(data.contextWindow) && data.contextWindow > 0) contextWindow = data.contextWindow
        break
      case 'assistant/message': {
        const usage = data.usage
        if (usage !== null && typeof usage === 'object') {
          const total = Number(usage.inputTokens ?? 0) + Number(usage.cacheReadTokens ?? 0)
            + Number(usage.cacheWriteTokens ?? 0)
          // Current pressure, not the historical maximum: compaction lowers it.
          if (Number.isFinite(total) && total >= 0) contextTokens = total
        }
        break
      }
      default:
        break
    }
  }

  return finish(false)
}

/**
 * Turn one `turn/end.reason` into a bounded, human-readable error record.
 * @param reason - `TurnEndReason` (object) or a bare string in older logs.
 * @param seq - log offset for tracing.
 */
function describeTurnError(reason, seq) {
  const kind = reason !== null && typeof reason === 'object' ? reason.kind : String(reason)
  const failure = reason !== null && typeof reason === 'object' ? reason.error : undefined
  const message = failure !== null && typeof failure === 'object'
    ? String(failure.message ?? failure.code ?? kind)
    : String(failure ?? kind)
  const code = failure !== null && typeof failure === 'object' && typeof failure.code === 'string'
    ? failure.code
    : undefined
  return { kind, code, message: truncate(message, 600), seq }
}
