import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { HandoffHub } from '../index.js'
import {
  DEFAULT_LIMITS,
  advance,
  assess,
  autoRequestCount,
  buildSummary,
  countEvents,
  createRecord,
  emptyCounts,
  isDeliverable,
  normalizeLimits,
  planNext,
  resultOf,
  truncate,
} from '../core.mjs'

/** One session event in log order. */
const ev = (type, data, seq = 0) => ({ type, seq, time: seq, data })

test('steps and retries both count as model requests', () => {
  const counted = countEvents([
    ev('step/start', { turn: 1, step: 0 }, 1),
    ev('request/context', { provider: 'xinchi', model: 'gpt-6.1-sol', contextWindow: 400000 }, 2),
    ev('step/start', { turn: 1, step: 1 }, 3),
    ev('llm/retry-started', {}, 4),
  ])
  assert.equal(counted.counts.steps, 2)
  assert.equal(counted.counts.requests, 3)
  assert.equal(counted.counts.xinchiRequests, 3)
  assert.equal(counted.provider, 'xinchi')
  assert.equal(counted.model, 'gpt-6.1-sol')
})

test('the first request is not credited to the previous provider', () => {
  const counted = countEvents([
    ev('request/context', { provider: 'dora', model: 'cn:deepseek-v4.1-flash', contextWindow: 1000000 }, 1),
    ev('step/start', { turn: 1, step: 0 }, 2),
    ev('request/context', { provider: 'xinchi', model: 'gpt-6.1-sol' }, 3),
  ])
  assert.equal(counted.attributed.xinchi, 1)
  assert.equal(counted.attributed.dora, undefined)
  assert.equal(counted.counts.xinchiRequests, 1)
})

test('requests still pending at a turn boundary are credited, not dropped', () => {
  const counted = countEvents([
    ev('request/context', { provider: 'xinchi', model: 'gpt-6.1-sol' }, 1),
    ev('step/start', { turn: 1, step: 0 }, 2),
    ev('turn/end', { reason: { kind: 'stop' } }, 3),
  ])
  assert.equal(counted.pending, 0)
  assert.equal(counted.counts.xinchiRequests, 1)
})

test('a turn-limit failure is recognised', () => {
  const counted = countEvents([
    ev('turn/end', {
      reason: {
        kind: 'error',
        error: { code: 'session_turn_limit_exceeded', message: 'session_turn_limit_exceeded' },
      },
    }, 1),
  ])
  assert.equal(counted.counts.errors, 1)
  assert.ok(counted.turnLimitError !== null)
  assert.match(counted.turnLimitError.message, /session_turn_limit_exceeded/)
})

test('context pressure follows the latest message, not the historical maximum', () => {
  const counted = countEvents([
    ev('assistant/message', { usage: { inputTokens: 900, cacheReadTokens: 100 } }, 1),
    ev('assistant/message', { usage: { inputTokens: 300, cacheReadTokens: 0 } }, 2),
    ev('request/context', { provider: 'xinchi', contextWindow: 1000 }, 3),
  ])
  assert.equal(counted.contextTokens, 300)
  assert.equal(counted.contextWindow, 1000)
})

test('the scan cap is reported instead of hidden', () => {
  const events = Array.from({ length: 5 }, (_, index) => ev('step/start', { turn: 1, step: index }, index))
  assert.equal(countEvents(events, { maxEvents: 3 }).truncatedScan, true)
  assert.equal(countEvents(events).truncatedScan, false)
})

test('thresholds use Xinchi requests, not total requests', () => {
  const mixedProviderCounts = { ...emptyCounts(), requests: 988, xinchiRequests: 3 }
  const mixedAssessment = assess({ counts: mixedProviderCounts })
  assert.equal(mixedAssessment.phase, 'idle')
  assert.equal(mixedAssessment.requestRatio, 0.03)
  assert.equal(mixedAssessment.reason, '')

  const boundaries = [
    [74, 'idle'],
    [75, 'warned'],
    [84, 'warned'],
    [85, 'prepare'],
    [92, 'prepare'],
    [93, 'force-local'],
    [94, 'force-local'],
    [95, 'stop'],
  ]
  for (const [xinchiRequests, expectedPhase] of boundaries) {
    const assessed = assess({
      counts: { ...emptyCounts(), requests: 988, xinchiRequests },
    })
    assert.equal(assessed.phase, expectedPhase, `at ${xinchiRequests} Xinchi requests`)
    assert.equal(assessed.requestRatio, xinchiRequests / DEFAULT_LIMITS.limit)
  }
})

test('Host projection phase matches command rendering for mixed providers and boundaries', () => {
  const hub = new HandoffHub({})
  const projection = hub.projectionDefinition()
  const session = { id: 'projection-phase-test' }

  for (const xinchiRequests of [3, 74, 75, 84, 85, 92, 93, 94, 95]) {
    const requests = 988
    const attributed = { xinchi: xinchiRequests, dora: requests - xinchiRequests }
    const state = {
      ...projection.init(),
      turns: 88,
      steps: 988,
      requests,
      attributed,
      provider: 'xinchi',
      contextTokens: 140,
      contextWindow: 1000,
      contextRatio: 0.14,
    }
    const stats = {
      counts: { ...emptyCounts(), turns: 88, steps: 988, requests, xinchiRequests },
      attributed,
      pending: 0,
      provider: 'xinchi',
      contextTokens: 140,
      contextWindow: 1000,
    }
    const projected = projection.wire.view(state)
    const rendered = hub.render(session, stats)
    assert.equal(projected.phase, rendered.phase, `at ${xinchiRequests} Xinchi requests`)
    assert.equal(projected.counters.xinchiRequests, rendered.counters.xinchiRequests)
  }
})

test('read-only status does not evaluate or persist', async () => {
  const hub = new HandoffHub({})
  let evaluateCalls = 0
  let persistCalls = 0
  hub.evaluate = () => { evaluateCalls += 1 }
  hub.persist = () => { persistCalls += 1 }
  const session = {
    id: 'read-only-status-test',
    seq: 2,
    snapshotEvents: () => [
      ev('request/context', { provider: 'xinchi', model: 'gpt-6.1-sol' }, 1),
      ev('step/start', { turn: 1, step: 0 }, 2),
    ],
  }

  const result = await hub.action('status', session)
  assert.equal(result.autoEnabled, true)
  assert.equal(result.counters.xinchiRequests, 1)
  assert.equal(result.phase, 'idle')
  assert.equal(evaluateCalls, 0)
  assert.equal(persistCalls, 0)
})

test('setting the automatic switch persists the confirmed value', (t) => {
  const hub = new HandoffHub({})
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-handoff-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  hub.dir = directory
  hub.stateFile = path.join(directory, 'state.json')

  hub.setAutomatic(false)

  assert.equal(hub.autoEnabled, false)
  const saved = JSON.parse(fs.readFileSync(hub.stateFile, 'utf8'))
  assert.equal(saved.config.autoEnabled, false)
})

test('failed automatic-switch persistence rolls back the in-memory value', () => {
  const hub = new HandoffHub({})
  hub.autoEnabled = true
  hub.persist = () => { throw new Error('simulated state-write failure') }

  assert.throws(() => hub.setAutomatic(false), /simulated state-write failure/)
  assert.equal(hub.autoEnabled, true)
})

test('automatic fallback ignores old errors, other providers and the disabled switch', () => {
  const freshLimit = { kind: 'error', error: { code: 'session_turn_limit_exceeded' } }
  for (const [provider, automatic, reason, expected] of [
    ['openminds', true, freshLimit, 0],
    ['xinchi', false, freshLimit, 0],
    ['xinchi', true, { kind: 'stop' }, 0],
    ['xinchi', true, { kind: 'error', error: { code: 'SERVER' } }, 0],
    ['xinchi', true, freshLimit, 1],
  ]) {
    const hub = new HandoffHub({})
    hub.autoEnabled = automatic
    hub.absorb = () => ({ provider, counts: emptyCounts(), turnLimitError: { seq: 1, message: 'old session_turn_limit_exceeded' } })
    hub.evaluate = () => {}
    hub.deliverWhenIdle = async () => {}
    let fallbackCalls = 0
    hub.limitFallback = async () => { fallbackCalls += 1 }
    hub.onEvent({ id: 'isolated-event-test' }, ev('turn/end', { reason }, 100))
    assert.equal(fallbackCalls, expected, `${provider}, automatic=${automatic}, ${reason.kind}`)
  }
})

test('context pressure is reported separately from the request counter', () => {
  const assessed = assess({
    counts: { ...emptyCounts(), requests: 5 },
    contextTokens: 600,
    contextWindow: 1000,
  })
  assert.equal(assessed.phase, 'idle')
  assert.equal(assessed.contextRatio, 0.6)
  assert.match(assessed.reason, /context 60\.0%/)
})

test('the summary is deterministic, bounded, and states its source', () => {
  const lines = ['did the thing', 'left the other thing open for review']
  const one = buildSummary({
    sessionId: 's1', counts: { ...emptyCounts(), requests: 3 }, requestId: 'r1',
    lines, local: true, generatedAt: '2026-01-01T00:00:00.000Z',
  })
  const two = buildSummary({
    sessionId: 's1', counts: { ...emptyCounts(), requests: 3 }, requestId: 'r1',
    lines, local: true, generatedAt: '2026-01-01T00:00:00.000Z',
  })
  assert.equal(one, two)
  assert.match(one, /local log extraction/)
  assert.match(one, /must not be modified or archived/)
  assert.ok(one.length <= DEFAULT_LIMITS.summaryMaxChars)
})

test('an oversized summary is cut to the budget', () => {
  const out = buildSummary({ sessionId: 's', lines: ['x'.repeat(60000)] })
  assert.ok(out.length <= DEFAULT_LIMITS.summaryMaxChars)
})

test('the plan machine walks prepare → deliver → attach → prompt → done', () => {
  let record = createRecord({ sessionId: 's1' })
  assert.equal(planNext(record).kind, 'noop')

  record = advance(record, { phase: 'prepared', summary: 'x' })
  assert.equal(isDeliverable(record), true)
  assert.equal(planNext(record).kind, 'deliver')

  record = advance(record, { phase: 'created', targetSessionId: 't1' })
  assert.equal(planNext(record, { targetExists: true }).kind, 'attach')
  assert.equal(planNext(record, { targetExists: false }).kind, 'deliver')

  record = advance(record, { phase: 'attached' })
  assert.equal(planNext(record).kind, 'prompt')

  record = advance(record, { phase: 'prompted' })
  assert.equal(planNext(record, { requestIdSeen: true }).kind, 'done')
  assert.equal(planNext(record, { requestIdSeen: false }).kind, 'verify')
})

test('a failed record stops delivery and reports ok:false', () => {
  const record = advance(createRecord({ sessionId: 's' }), { phase: 'failed', error: 'boom' })
  assert.equal(isDeliverable(record), false)
  assert.equal(planNext(record).kind, 'noop')

  const out = resultOf(record, { counts: emptyCounts() })
  assert.equal(out.ok, false)
  assert.equal(out.error, 'boom')
  assert.equal(out.summaryPath, null)
  assert.equal(out.targetSessionId, null)
})

test('the result shape keeps unknown values unknown rather than zero', () => {
  const out = resultOf(null, { counts: { ...emptyCounts(), xinchiRequests: null }, contextRatio: undefined })
  assert.equal(out.ok, true)
  assert.equal(out.phase, 'idle')
  assert.equal(out.counters.contextRatio, null)
  assert.equal(out.summaryPath, null)
  assert.equal(out.autoEnabled, false)
  assert.deepEqual(out.thresholds, { warn: 75, prepare: 85, forceLocal: 93, stop: 95, limit: 100 })
})

test('limit overrides stay ordered and keep their defaults', () => {
  const limits = normalizeLimits({ warn: 10, prepare: 5, limit: 20 })
  assert.equal(limits.limit, 20)
  assert.ok(limits.warn < limits.prepare)
  assert.ok(limits.prepare < limits.stop)
  assert.ok(limits.stop < limits.limit)
  assert.equal(normalizeLimits().forceLocal, 93)
  assert.deepEqual(normalizeLimits().autoProviders, ['xinchi'])
})

test('a reduced request ceiling keeps every threshold positive and ordered', () => {
  for (const override of [{ limit: 20 }, { stop: 3 }, { limit: 1 }, { warn: 0.1, prepare: 0.1, stop: 0.1 }]) {
    const limits = normalizeLimits(override)
    assert.ok(limits.warn >= 1)
    assert.ok(limits.warn < limits.prepare)
    assert.ok(limits.prepare <= limits.forceLocal)
    assert.ok(limits.forceLocal <= limits.stop)
    assert.ok(limits.stop < limits.limit)
  }
})

test('only the configured providers count as automatic', () => {
  assert.equal(autoRequestCount({ xinchi: 2, dora: 5 }, 1, 'xinchi'), 3)
  assert.equal(autoRequestCount({ dora: 5 }, 1, 'dora'), 0)
  assert.equal(autoRequestCount({}, 2, 'xinchi'), 2)
})

test('truncate never exceeds its budget', () => {
  assert.equal(truncate('abcdef', 3).length, 3)
  assert.equal(truncate('abc', 10), 'abc')
  assert.equal(truncate(null, 4), '')
})
