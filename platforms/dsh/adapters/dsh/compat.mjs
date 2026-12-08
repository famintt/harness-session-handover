/** Preserve the installed DSH 1.x helper contract over the shared implementation. */
import { assessRequests, buildSummary as sharedSummary } from '../../shared/core.mjs'
import { DEFAULT_LIMITS } from './policy.mjs'
import { emptyCounts } from './events.mjs'
export * from '../../shared/core.mjs'
export * from './events.mjs'
export * from './policy.mjs'

export function assess(input) {
  return assessRequests({ ...input, requests: input.counts?.xinchiRequests, requestLabel: 'Xinchi model requests', limits: input.limits ?? DEFAULT_LIMITS })
}
export function buildSummary(input) {
  return sharedSummary({ ...input, platform: 'dsh', scopedRequests: input.counts?.xinchiRequests, limits: input.limits ?? DEFAULT_LIMITS })
}

/**
 * The single result shape returned by both the command and the tool.
 * @param record - persisted record (or null).
 * @param status - `{ counts, contextRatio, limits, autoEnabled }`
 */
export function resultOf(record, status) {
  const limits = status.limits ?? DEFAULT_LIMITS
  const counts = status.counts ?? emptyCounts()
  const phase = record === null || record === undefined || record.phase === 'idle'
    ? assess({ counts, limits }).phase : record.phase
  return {
    ok: record === null || record === undefined ? true : record.phase !== 'failed',
    phase,
    counters: {
      turns: counts.turns,
      steps: counts.steps,
      xinchiRequests: counts.xinchiRequests,
      contextRatio: Number.isFinite(status.contextRatio) ? Math.round(status.contextRatio * 1000) / 1000 : null,
      requests: counts.requests,
      toolCalls: counts.toolCalls,
      errors: counts.errors,
    },
    thresholds: {
      warn: limits.warn,
      prepare: limits.prepare,
      forceLocal: limits.forceLocal,
      stop: limits.stop,
      limit: limits.limit,
    },
    summaryPath: record?.savedSummaryPath ?? record?.summaryPath ?? null,
    targetSessionId: record?.targetSessionId ?? null,
    error: record?.error ?? null,
    autoEnabled: status.autoEnabled === true,
  }
}
