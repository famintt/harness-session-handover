import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { assessRequests, buildContinuationPrompt, buildSummary, handoffTitle, truncate } from '../shared/core.mjs'
import { FileStore, executeRecord, prepareHandoff, recordId } from '../shared/store.mjs'
import { runChain } from '../shared/controller.mjs'
import { nativeHookContext, parseArgs, progressText, routeAndBudget } from '../bin/handoff.mjs'

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-shared-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return { directory, store: new FileStore(directory) }
}
function seed(directory, extra = {}) {
  return { platform: 'codex', sourceSessionId: 'source', cwd: directory, route: { model: 'explicit', sandbox: 'read-only' }, budget: { maxMessages: 3 }, summary: 'Goal: finish the user request.\nOpen: run tests.', ...extra }
}

test('shared assessment has no implicit Xinchi ceiling or unknown zero', () => {
  assert.equal(assessRequests({ requests: null }).requestRatio, undefined)
  assert.equal(assessRequests({ requests: 988 }).phase, 'idle')
  assert.equal(assessRequests({ requests: 3, limits: { warn: 2, limit: 20 } }).phase, 'warned')
})
test('portable summary preserves goal, count uncertainty and continuation rules', () => {
  const summary = buildSummary({ platform: 'codex', sessionId: 'one', local: true, goal: 'Original objective', counts: { modelRequests: null, assistantMessages: 3 }, lines: ['x'.repeat(40000)] })
  assert.ok(summary.length <= 20000)
  assert.match(summary, /model requests: unknown/)
  assert.match(summary, /Original objective/)
  assert.match(summary, /previous session is preserved/)
  assert.match(summary, /not model-request attempts/)
  assert.match(buildContinuationPrompt({ requestId: 'marker', summary }), /handoff-request: marker/)
  assert.equal(truncate('😀abc', 2), '…')
  assert.equal(truncate('abc', 0), '')
})
test('provider/session keys cannot escape the state directory', () => {
  assert.match(recordId('codex', '../source'), /^[a-f0-9]{32}$/)
  assert.notEqual(recordId('codex', 'same'), recordId('claude-code', 'same'))
  assert.throws(() => recordId('dsh', 'source'), /platform/)
})

test('continuation title is short and deterministic while its full request marker survives', () => {
  const requestId='753106f7-d711-46e9-a2a7-0123456789ab'
  const record={requestId,summary:'Continue the original goal'}
  assert.equal(handoffTitle(record),'handoff-753106f7d711')
  const prompt=buildContinuationPrompt(record)
  assert.equal(prompt.split('\n')[0],'handoff-753106f7d711')
  assert.ok(prompt.includes(`handoff-request: ${requestId}`))
  assert.equal(handoffTitle({sessionId:'legacy-source'}),handoffTitle({sessionId:'legacy-source'}))
  assert.match(handoffTitle({sessionId:'legacy-source'}),/^handoff-[a-f0-9]+$/)
})
test('preparation is idempotent and writes summary before record', async t => {
  const { store, directory } = fixture(t)
  const one = await prepareHandoff(store, seed(directory))
  const two = await prepareHandoff(store, seed(directory, { summary: 'replacement must not overwrite prior record' }))
  assert.equal(one.requestId, two.requestId)
  assert.equal(fs.readFileSync(two.summaryPath, 'utf8'), one.summary)
  assert.equal(store.list().length, 1)
})
test('an unwritable summary never creates a deliverable record', async t => {
  const { store, directory } = fixture(t)
  store.summary = () => { throw new Error('disk full') }
  await assert.rejects(prepareHandoff(store, seed(directory)), /disk full/)
  assert.equal(store.read(recordId('codex', 'source')), null)
})
test('exclusive record lock rejects concurrent launching', async t => {
  const { store, directory } = fixture(t)
  const record = await prepareHandoff(store, seed(directory))
  let finish
  const locked = store.locked(record.id, () => new Promise(resolve => { finish = resolve }))
  await assert.rejects(store.locked(record.id, () => null), /already locked/)
  finish(); await locked
})
test('delivery persists launching and target before model work and never launches twice', async t => {
  const { store, directory } = fixture(t)
  const record = await prepareHandoff(store, seed(directory))
  let calls = 0
  const adapter = async options => {
    calls += 1
    assert.equal(store.read(record.id).phase, 'launching')
    assert.deepEqual(options.route, record.route)
    assert.equal(options.cwd, directory)
    assert.match(options.prompt, /handoff-request:/)
    assert.equal(options.title, options.prompt.split('\n')[0])
    assert.match(options.title, /^handoff-[0-9a-f]{12}$/)
    options.onEvent({ kind: 'session', sessionId: 'fresh' })
    assert.equal(store.read(record.id).targetSessionId, 'fresh')
    return { sessionId: 'fresh', outcome: 'complete', messages: [], counters: { modelRequests: null }, route: options.route, titleStatus: 'applied' }
  }
  const one = await executeRecord(store, record.id, adapter)
  const two = await executeRecord(store, record.id, adapter)
  assert.equal(calls, 1)
  assert.equal(one.record.phase, 'finished')
  assert.equal(one.record.result.titleStatus, 'applied')
  assert.equal(two.reused, true)
})
test('ambiguous launch failure is durable and refuses automatic retry', async t => {
  const { store, directory } = fixture(t)
  const record = await prepareHandoff(store, seed(directory))
  await assert.rejects(executeRecord(store, record.id, async () => { throw new Error('connection lost after launch') }), /connection lost/)
  assert.equal(store.read(record.id).phase, 'uncertain')
  let calls = 0
  await assert.rejects(executeRecord(store, record.id, async () => { calls += 1 }), /outcome is uncertain/)
  assert.equal(calls, 0)
})
test('automatic controller respects cap and saves the next summary with original goal', async t => {
  const { store, directory } = fixture(t)
  const initialRecord = await prepareHandoff(store, seed(directory, { goal: 'Original goal must remain active' }))
  let calls = 0
  const adapter = async options => {
    const sessionId = `fresh-${++calls}`
    options.onEvent({ kind: 'session', sessionId })
    return { sessionId, outcome: 'handoff', reason: 'budget reached', route: options.route, counters: { modelRequests: null, assistantMessages: 3 }, messages: [{ role: 'assistant', content: 'Finished A; B remains open.' }] }
  }
  const result = await runChain({ store, adapter, initialRecord, auto: true, maxHandoffs: 1 })
  assert.equal(calls, 2)
  assert.equal(result.rotations, 1)
  assert.equal(result.outcome, 'handoff-ready')
  assert.equal(result.nextRecord.phase, 'prepared')
  assert.match(result.nextRecord.summary, /Original goal must remain active/)
  assert.match(result.nextRecord.summary, /B remains open/)
})
test('account limit error never rotates and manual mode stops at a prepared handoff', async t => {
  const { store, directory } = fixture(t)
  let calls = 0
  const initialRecord = await prepareHandoff(store, seed(directory))
  const errorResult = await runChain({ store, initialRecord, auto: true, adapter: async () => {
    calls += 1; return { sessionId: 'fresh', outcome: 'error', error: 'rate_limit_exceeded', counters: {} }
  } })
  assert.equal(calls, 1); assert.equal(errorResult.outcome, 'error'); assert.equal(store.list().length, 1)
})
test('completed record retains bounded progress for recovery before preparing continuation', async t => {
  const { store, directory } = fixture(t)
  const initialRecord = await prepareHandoff(store, seed(directory, { goal: 'Keep this goal' }))
  await executeRecord(store, initialRecord.id, async () => ({ sessionId: 'fresh', outcome: 'handoff', messages: [{ role: 'assistant', content: 'Next: verify X.' }], counters: {} }))
  let called = false
  const result = await runChain({ store, initialRecord, adapter: async () => { called = true }, auto: false })
  assert.equal(called, false)
  assert.match(result.nextRecord.summary, /verify X/)
})
test('continuation always points to the full saved goal after interrupted initial prepare', async t => {
  const { store, directory } = fixture(t)
  const goal = 'Original constraints '.repeat(700)
  const record = await prepareHandoff(store, seed(directory, { goal }))
  assert.ok(record.goal.length < goal.length)
  assert.equal(fs.readFileSync(record.goalPath, 'utf8'), goal)
  const prompt = buildContinuationPrompt(record)
  assert.ok(prompt.includes(record.goalPath))
  assert.ok(prompt.includes(record.summaryPath))
  assert.match(prompt, /Read this file before continuing/)
})

test('CLI progress handles nested adapter messages and reserved sessions', () => {
  assert.equal(progressText({ kind: 'message', message: { role: 'assistant', content: 'hello' } }).trim(), 'hello')
  assert.equal(progressText({ kind: 'message', message: { role: 'user', content: 'input' } }), '')
  assert.match(progressText({ kind: 'session', sessionId: 'reserved-id', status: 'starting' }), /reserved reserved-id/)
  assert.match(progressText({ kind: 'session', sessionId: 'real-id' }), /session real-id/)
})

test('a stale lock is never reclaimed during automatic continuation', async t => {
  const { store, directory } = fixture(t)
  const record = await prepareHandoff(store, seed(directory))
  const lockPath = store.file(record.id, 'lock')
  const owner = JSON.stringify({ pid: 987654321, host: os.hostname(), token: 'stale' })
  fs.writeFileSync(lockPath, owner)
  await assert.rejects(store.locked(record.id, () => assert.fail('must not run')), /already locked/)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), owner)
})

test('oversized metadata is rejected before goal or summary files are written', async t => {
  const { store, directory } = fixture(t)
  await assert.rejects(prepareHandoff(store, seed(directory, { route: { model: 'x'.repeat(13000) }, goal: 'original goal' })), /metadata/)
  assert.deepEqual(fs.readdirSync(directory), [])
})

test('prelaunch cancellation leaves a prepared record for an explicit later start', async t => {
  const { store, directory } = fixture(t)
  const record = await prepareHandoff(store, seed(directory))
  const abort = new AbortController(); abort.abort()
  const result = await executeRecord(store, record.id, () => assert.fail('must not launch'), { signal: abort.signal })
  assert.equal(result.result.outcome, 'cancelled')
  assert.equal(store.read(record.id).phase, 'prepared')
})

test('cancellation at a rotation boundary saves the next handoff without launching it', async t => {
  const { store, directory } = fixture(t)
  const initialRecord = await prepareHandoff(store, seed(directory))
  const abort = new AbortController()
  let calls = 0
  const result = await runChain({ store, initialRecord, auto: true, signal: abort.signal, adapter: async options => {
    calls += 1
    options.onEvent({ kind: 'session', sessionId: 'fresh' })
    abort.abort()
    return { sessionId: 'fresh', outcome: 'handoff', messages: [], route: options.route }
  } })
  assert.equal(result.outcome, 'cancelled'); assert.equal(calls, 1)
  assert.equal(result.nextRecord.phase, 'prepared')
})

test('conflicting target identity persists uncertainty and blocks another launch', async t => {
  const { store, directory } = fixture(t)
  const record = await prepareHandoff(store, seed(directory))
  await assert.rejects(executeRecord(store, record.id, async options => {
    assert.equal(options.sourceSessionId, record.sourceSessionId)
    assert.equal(options.sessionId, undefined)
    options.onEvent({ kind: 'session', sessionId: 'fresh' })
    return { sessionId: 'other', outcome: 'complete' }
  }), /conflicting session/)
  assert.equal(store.read(record.id).targetSessionId, 'fresh')
  assert.equal(store.read(record.id).phase, 'uncertain')
})

test('Unicode progress and counters stay within the durable record byte limit', async t => {
  const { store, directory } = fixture(t)
  const record = await prepareHandoff(store, seed(directory, { summary: String.fromCharCode(0).repeat(20000) }))
  const messages = Array.from({ length: 80 }, () => ({ role: 'assistant', content: String.fromCodePoint(0x1f600).repeat(1800) }))
  const result = await executeRecord(store, record.id, async () => ({ sessionId: 'fresh', outcome: 'handoff', messages, counters: { extra: 'x'.repeat(5000) } }))
  assert.equal(result.record.phase, 'finished')
  assert.ok(fs.statSync(store.file(record.id)).size <= 256 * 1024)
  assert.ok(Buffer.byteLength(JSON.stringify(result.record.result.messages)) <= 20 * 1024)
  assert.deepEqual(result.record.result.counters, {})
})

test('CLI rejects cross-platform route flags and absent or duplicate values', () => {
  assert.throws(() => parseArgs(['run', '--auto', '--auto']), /duplicate/)
  assert.throws(() => parseArgs(['run', '--model']), /needs a value/)
  assert.throws(() => parseArgs(['start', '--record', 'r', '--model', 'other']), /does not apply/)
  assert.throws(() => routeAndBudget('codex', { 'permission-mode': 'default' }), /Codex uses/)
  assert.throws(() => routeAndBudget('claude-code', { sandbox: 'read-only' }), /Claude Code uses/)
  assert.throws(() => routeAndBudget('codex', { 'max-messages': '-2' }), /positive integer/)
})
test('native hook is contextual only, preserves session identifier and exposes no autostart', () => {
  const result = nativeHookContext('claude-code', { session_id: 'native-id', cwd: 'C:/work', model: 'model', permission_mode: 'default' })
  assert.equal(result.hookSpecificOutput.hookEventName, 'SessionStart')
  assert.match(result.hookSpecificOutput.additionalContext, /native-id/)
  assert.match(result.hookSpecificOutput.additionalContext, /does not enable it/)
})
test('CLI prepare/status execute in an isolated state directory without a model', t => {
  const { directory } = fixture(t)
  const cli = fileURLToPath(new URL('../bin/handoff.mjs', import.meta.url))
  const summary = path.join(directory, 'input.md')
  fs.writeFileSync(summary, 'Goal\nOpen work\nNext step')
  const record = JSON.parse(execFileSync(process.execPath, [cli, 'prepare', '--platform', 'codex', '--source-session', 'test-source', '--summary-file', summary, '--state-dir', directory, '--cwd', directory], { encoding: 'utf8', timeout: 5000 }))
  const stored = JSON.parse(execFileSync(process.execPath, [cli, 'status', '--record', record.id, '--state-dir', directory], { encoding: 'utf8', timeout: 5000 }))
  assert.equal(record.phase, 'prepared'); assert.equal(stored.sourceSessionId, 'test-source')
})
