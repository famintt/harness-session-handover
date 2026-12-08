/** Shared, bounded fresh-session rotation. Adapters own all native protocol details. */
import { buildSummary, extractLines } from './core.mjs'
import { executeRecord, prepareHandoff } from './store.mjs'

export function summaryForResult(result, record, goal) {
  return buildSummary({
    platform: record.platform, sessionId: result.sessionId ?? record.targetSessionId ?? record.sourceSessionId,
    model: result.route?.model ?? record.route?.model,
    provider: result.route?.provider ?? record.route?.provider,
    cwd: record.cwd, goal: goal || record.goal, goalPath: record.goalPath, previousSummaryPath: record.summaryPath,
    local: true, counts: result.counters, requestId: record.requestId,
    note: result.reason ?? 'explicit session budget reached',
    lines: extractLines(result.messages, 60),
  })
}

export async function runChain({ store, adapter, initialRecord, initialPrompt, auto = false, maxHandoffs = 3, executable, signal, onEvent }) {
  if (!Number.isSafeInteger(maxHandoffs) || maxHandoffs < 0 || maxHandoffs > 100) throw new Error('maxHandoffs must be an integer from 0 to 100')
  let record = initialRecord
  let prompt = initialPrompt
  let rotations = 0
  const chain = []
  for (;;) {
    const delivery = await executeRecord(store, record.id, adapter, { initialPrompt: prompt, executable, signal, onEvent })
    prompt = undefined
    record = delivery.record
    const result = delivery.result
    chain.push({ recordId: record.id, sessionId: result?.sessionId ?? record.targetSessionId, outcome: result?.outcome ?? record.outcome })
    if (result?.outcome !== 'handoff') return { outcome: result?.outcome ?? 'error', rotations, chain, record, result }
    if (!result.sessionId) throw new Error('cannot rotate without a verified source session ID')
    if (result.sessionId === record.sourceSessionId) throw new Error('adapter reused source session instead of creating a fresh conversation')
    const next = await prepareHandoff(store, {
      platform: record.platform, sourceSessionId: result.sessionId, cwd: record.cwd,
      route: result.route ?? record.route, budget: record.budget, goal: record.goal, goalPath: record.goalPath,
      summary: summaryForResult(result, record, record.goal),
    })
    if (!auto || rotations >= maxHandoffs || signal?.aborted) {
      return { outcome: signal?.aborted ? 'cancelled' : 'handoff-ready', rotations, chain, record, result, nextRecord: next }
    }
    rotations += 1
    onEvent?.({ kind: 'handoff', recordId: next.id, sourceSessionId: result.sessionId, rotation: rotations })
    record = next
  }
}
