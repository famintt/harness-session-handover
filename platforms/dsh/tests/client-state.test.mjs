import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

// Exercise the real non-rendering helpers. No React, DOM or browser simulation.
const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const helperSource = source.slice(source.indexOf('    var FALLBACK_ZH ='), source.indexOf('    var STYLE_ID ='))
const payload = (automatic, extra = {}) => ({
  ok: true, phase: 'idle', autoEnabled: automatic,
  counters: { turns: 88, steps: 988, xinchiRequests: 3, contextRatio: 0.14 },
  ...extra,
})
const envelope = value => ({ ok: true, value: { result: { kind: 'success', text: JSON.stringify(value) } } })
function helpers(ctx = null) {
  const sandbox = {
    runtime: { ctx, lang: 'en' },
    PACKAGE_ID: '@local/dsh-session-handoff', COMMAND_NAME: 'handoff',
    DEFAULT_THRESHOLDS: { warn: 75, prepare: 85, stop: 95, limit: 100 },
    setTimeout, clearTimeout,
  }
  vm.runInNewContext(helperSource + '\nthis.api = {normalize, mergeHealth, store, refreshStatus, callHost, translate, phaseText, FALLBACK_ZH, FALLBACK_EN};', sandbox)
  return { ...sandbox.api, runtime: sandbox.runtime }
}

test('live projection preserves confirmed automatic setting and handoff record', () => {
  const { normalize, mergeHealth } = helpers()
  for (const autoEnabled of [true, false]) {
    const previous = normalize(payload(autoEnabled, {
      phase: 'prepared', summaryPath: 'summary.md', targetSessionId: 'target-session', queued: true,
    }))
    const projection = normalize({ phase: 'idle', counters: { steps: 999, xinchiRequests: 4 } })
    const merged = mergeHealth(previous, projection, true)
    assert.equal(merged.autoEnabled, autoEnabled)
    assert.equal(merged.phase, 'prepared')
    assert.equal(merged.summaryPath, 'summary.md')
    assert.equal(merged.targetSessionId, 'target-session')
    assert.equal(merged.queued, true)
    assert.equal(merged.counters.steps, 999)
    assert.equal(merged.counters.xinchiRequests, 4)
    assert.equal(merged.ok, true)
  }
})

test('missing automatic state stays unknown until the complete Host reply', () => {
  const { normalize, mergeHealth } = helpers()
  const projected = normalize({ phase: 'idle', counters: { xinchiRequests: 3 } })
  assert.equal(projected.autoEnabled, null)
  assert.equal(projected.counters.steps, null)
  assert.equal(mergeHealth(null, projected, true).autoEnabled, null)
  assert.equal(mergeHealth(projected, normalize(payload(false)), false).autoEnabled, false)
})

test('confirmed global switch updates session caches without mixing their records', () => {
  const { store, normalize } = helpers()
  store.patch({ sessionId: 'b' })
  store.commit('a', normalize(payload(true, { summaryPath: 'a.md' })))
  store.commit('b', normalize(payload(true, { summaryPath: 'b.md' })))
  store.commit('a', normalize(payload(false, { summaryPath: 'a.md' })))
  assert.equal(store.healthOf('a').autoEnabled, false)
  assert.equal(store.healthOf('b').autoEnabled, false)
  assert.equal(store.healthOf('a').summaryPath, 'a.md')
  assert.equal(store.get().health.summaryPath, 'b.md')
  store.commit('b', normalize({ phase: 'idle', counters: { xinchiRequests: 8 } }), true)
  assert.equal(store.healthOf('b').autoEnabled, false)
})

test('session feedback and busy state remain isolated when a late answer arrives', () => {
  const { store } = helpers()
  store.patch({ sessionId: 'a' })
  store.setBusy('a', 'status')
  store.patch({ sessionId: 'b' })
  store.setBusy('b', 'prepare')
  store.setOutcome('a', { kind: 'done', text: 'saved' })
  store.setBusy('a', '')
  assert.equal(store.busyOf('b'), 'prepare')
  assert.equal(store.outcomeOf('b'), null)
  assert.equal(store.outcomeOf('a').text, 'saved')
  assert.equal(store.get().sessionId, 'b')
})

test('status loads automatic state even when counters have already projected', async () => {
  const calls = []
  let resolveRemote
  const ctx = { remote: { commands: { execute: (...args) => {
    calls.push(args)
    return new Promise(resolve => { resolveRemote = resolve })
  } } } }
  const { store, normalize, refreshStatus } = helpers(ctx)
  store.patch({ sessionId: 'a' })
  store.commit('a', normalize({ phase: 'idle', counters: { steps: 988, xinchiRequests: 3 } }), true)
  const pending = refreshStatus('a')
  assert.equal(store.busyOf('a'), 'status')
  assert.equal(refreshStatus('a'), undefined)
  await Promise.resolve()
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'a')
  assert.deepEqual(JSON.parse(calls[0][1].slice('/handoff '.length)), { action: 'status' })
  resolveRemote(envelope(payload(true)))
  await pending
  assert.equal(store.healthOf('a').autoEnabled, true)
  assert.equal(store.busyOf('a'), '')
  assert.equal(store.outcomeOf('a'), null)
})

test('failed status is visible, unlocks the controls and permits explicit retry', async () => {
  let fail = true
  const ctx = { remote: { commands: { execute: () => {
    if (fail) throw new Error('read failed')
    return envelope(payload(false))
  } } } }
  const { store, refreshStatus } = helpers(ctx)
  store.patch({ sessionId: 'a' })
  await refreshStatus('a')
  assert.equal(store.busyOf('a'), '')
  assert.equal(store.outcomeOf('a').kind, 'error')
  assert.match(store.outcomeOf('a').text, /read failed/)
  assert.equal(store.healthOf('a'), null)
  fail = false
  await refreshStatus('a')
  assert.equal(store.healthOf('a').autoEnabled, false)
  assert.equal(store.outcomeOf('a'), null)
})

test('late failing status cannot write another session feedback', async () => {
  let rejectRemote
  const ctx = { remote: { commands: { execute: () => new Promise((_, reject) => { rejectRemote = reject }) } } }
  const { store, refreshStatus } = helpers(ctx)
  store.patch({ sessionId: 'a' })
  const pending = refreshStatus('a')
  await Promise.resolve()
  store.patch({ sessionId: 'b' })
  store.setBusy('b', 'prepare')
  rejectRemote(new Error('a read failed'))
  await pending
  assert.equal(store.get().sessionId, 'b')
  assert.equal(store.busyOf('b'), 'prepare')
  assert.equal(store.outcomeOf('b'), null)
  assert.equal(store.outcomeOf('a').kind, 'error')
})

test('Remote contract rejects missing commands, invalid JSON and transport failures', async () => {
  const { callHost } = helpers()
  const ctx = result => ({ remote: { commands: { execute: () => result } } })
  await assert.rejects(callHost(ctx({ ok: false, error: { code: 'OFFLINE', message: 'disconnected' } }), 'a', { action: 'status' }), /OFFLINE: disconnected/)
  await assert.rejects(callHost(ctx({ ok: true }), 'a', { action: 'status' }), /unknown command/)
  await assert.rejects(callHost(ctx({ ok: true, value: { result: { kind: 'success', text: 'not JSON' } } }), 'a', { action: 'status' }), /non-JSON/)
})

test('synchronous service access failures become recoverable status errors', async () => {
  const ctx = { get remote() { throw new Error('cannot get property remote without inject') } }
  const { refreshStatus, store } = helpers(ctx)
  let pending
  assert.doesNotThrow(() => { pending = refreshStatus('a') })
  await pending
  assert.equal(store.busyOf('a'), '')
  assert.match(store.outcomeOf('a').text, /without inject/)
})

test('locale fallbacks follow DSH active locale and cover every displayed key', () => {
  const { runtime, translate, phaseText, FALLBACK_ZH, FALLBACK_EN } = helpers()
  for (const [lang, fallback] of [['zh', FALLBACK_ZH], ['en', FALLBACK_EN]]) {
    runtime.ctx = { locale: { getSnapshot: () => ({ active: lang }) } }
    const disk = JSON.parse(fs.readFileSync(new URL('../locale/' + lang + '.json', import.meta.url), 'utf8'))
    for (const [key, value] of Object.entries(disk)) {
      if (key === 'meta') continue
      assert.equal(fallback[key], value, `${lang} fallback ${key}`)
    }
    for (const key of ['autoUnknown', 'autoSaved', 'retryStatus', 'stateOk', 'stateUnknown']) {
      assert.equal(translate(key => key, key), disk[key])
    }
    assert.equal(phaseText(null, 'idle'), disk.stateOk)
    assert.equal(phaseText(null, 'unrecognised'), disk.stateUnknown)
  }
})
