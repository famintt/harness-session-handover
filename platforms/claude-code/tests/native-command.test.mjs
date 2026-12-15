import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

// The host loads .js modules as ESM; a data URL gives Node the same module semantics.
const source = fs.readFileSync(new URL('../hooks/register.js', import.meta.url), 'utf8')
const { register } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
const target = '11111111-1111-4111-8111-111111111111'
const original = '22222222-2222-4222-8222-222222222222'
const record = '33333333-3333-4333-8333-333333333333'
const snapshot = '44444444-4444-4444-8444-444444444444'
const prepared = () => ({ status: 'prepared', recordId: record, sourceSessionId: original, targetSessionId: target, title: 'handoff-333333333333', summaryPath: '/saved/summary.md', prompt: 'Continue the original task with its constraints.' })

async function fixture({ existing = [], process, submit, sessionId = target } = {}) {
  const hooks = new Map(), calls = [], submissions = [], logs = [], specs = []
  let commands = [...existing], fallthrough = 0
  register((name, matcher, handler) => hooks.set(name, typeof matcher === 'function' ? matcher : handler))
  const $ = {
    plugin: { name: 'harness-session-handover', root: 'C:/Plugin with 空格' },
    ui: { log: text => logs.push(text) },
    command: {
      list: async () => commands,
      register: async spec => { specs.push(spec); commands = [...commands, { name: spec.name, source: 'plugin', plugin: 'harness-session-handover' }] },
    },
    session: { id: async () => sessionId },
    process: { run: async (argv, init) => { calls.push({ argv, init }); const result = await process?.(argv, init); return result ?? { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' } } },
    prompt: { submit: async input => { submissions.push(input); return submit ? submit(input) : { text: input.text } } },
  }
  await hooks.get('session.start')($, { cwd: '/project' }, async event => ({ cwd: event.cwd }))
  return { calls, submissions, logs, specs, setCommands: value => { commands = value }, get fallthrough() { return fallthrough }, run: args => hooks.get('command.run')($, { command: 'handoff', args }, async () => { fallthrough++; return { text: 'foreign command' } }) }
}
const json = value => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' })

test('native registration preserves SessionStart and runs without immediate or terminal-only flags', async () => {
  const hooks = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8'))
  assert.deepEqual(hooks.modules, ['./register.js'])
  assert.ok(hooks.hooks.SessionStart.length)
  const f = await fixture()
  assert.equal(f.specs[0].name, 'handoff')
  assert.equal(f.specs[0].immediate, undefined)
  assert.equal(f.specs[0].isTerminalOnly, undefined)
  assert.equal(f.calls.length, 0)
  assert.equal(f.submissions.length, 0)
})

test('bare handoff lists a target-bound snapshot without querying or submitting to a model', async () => {
  const context = 'Snapshot is fixed; choose only its numbered source.'
  const f = await fixture({ process: () => json({ snapshotId: snapshot, text: '1. Source conversation', context }) })
  const result = await f.run('')
  assert.deepEqual(result, { text: '1. Source conversation', isTextDisplayOnly: true, context: [context] })
  assert.deepEqual(f.calls[0], { argv: ['node', 'C:/Plugin with 空格/bin/handoff-picker.mjs', 'list', '--target-session', target], init: { timeoutMs: 30000 } })
  assert.equal(f.submissions.length, 0)
  assert.equal(f.fallthrough, 0)
})

test('numeric selection queues one explicit continuation and marks accepted without running the underlying command', async () => {
  const f = await fixture({ process: argv => json(argv[2] === 'choose' ? prepared() : { status: 'accepted' }) })
  const result = await f.run('3')
  assert.equal(result.isTextDisplayOnly, true)
  assert.equal(f.submissions.length, 1)
  assert.equal(f.submissions[0].text, prepared().prompt)
  assert.match(f.submissions[0].consent, /\/handoff 3/)
  assert.equal(f.submissions[0].asUser, undefined)
  assert.equal(f.submissions[0].wait, undefined)
  assert.deepEqual(f.calls[0].argv.slice(2), ['choose', '--target-session', target, '--selection', '3'])
  assert.deepEqual(f.calls[1].argv.slice(2), ['mark', '--target-session', target, '--record', record, '--outcome', 'accepted'])
  assert.equal(f.fallthrough, 0)
})

test('an uppercase host UUID matches the canonical picker receipt without allowing self-selection', async () => {
  const sessionId = 'ABCDEFAB-1234-4123-8123-123456789ABC'
  const canonical = sessionId.toLowerCase()
  const choice = { ...prepared(), targetSessionId: canonical }
  const host = await fixture({ sessionId, process: argv => json(argv[2] === 'choose' ? choice : { status: 'accepted' }) })
  await host.run('1')
  assert.equal(host.submissions.length, 1)
  assert.deepEqual(host.calls.map(call => call.argv[4]), [canonical, canonical])
  assert.equal(host.calls[1].argv.at(-1), 'accepted')
  const self = await fixture({ sessionId: canonical, process: () => json({ ...choice, sourceSessionId: sessionId }) })
  await self.run('1')
  assert.equal(self.submissions.length, 0)
})

test('duplicate or invalid source selection never injects another prompt', async () => {
  for (const selection of [{ status: 'already-selected' }, { ...prepared(), sourceSessionId: target }, { ...prepared(), targetSessionId: original }]) {
    const f = await fixture({ process: () => json(selection) })
    assert.equal((await f.run('1')).isTextDisplayOnly, true)
    assert.equal(f.submissions.length, 0)
    assert.equal(f.calls.length, 1)
  }
})

test('denied or uncertain prompt delivery is marked uncertain and never retried', async () => {
  for (const submit of [async () => ({ drop: 'Stopped by user' }), async () => ({ drop: 'called from a command.run hook, wait on the turn (host check)' }), async () => { throw new Error('Bridge disconnected') }]) {
    const f = await fixture({ process: argv => json(argv[2] === 'choose' ? prepared() : {}), submit })
    const result = await f.run('1')
    assert.match(result.text, /未确认/)
    assert.equal(result.isTextDisplayOnly, true)
    assert.equal(f.submissions.length, 1)
    assert.equal(f.calls[1].argv.at(-1), 'uncertain')
    assert.equal(result.context, undefined, 'Actual prompt refusal must not be bypassed by adding context')
    assert.equal(f.fallthrough, 0)
  }
})

test('a definite host-check limitation retains one complete prompt for the next ordinary user message', async () => {
  const f = await fixture({ process: argv => json(argv[2] === 'choose' ? prepared() : {}), submit: async () => { throw new Error('prompt.submit: called from a command.run hook, it would wait on the turn this hook is holding (host check)') } })
  const result = await f.run('1')
  assert.match(result.text, /发送“继续”/)
  assert.equal(result.isTextDisplayOnly, true)
  assert.deepEqual(result.context, [prepared().prompt])
  assert.equal(f.calls[1].argv.at(-1), 'uncertain')
  assert.equal(f.submissions.length, 1)
})

test('malformed output, timeout and nonzero errors stay local instead of falling through to a model', async () => {
  for (const process of [async () => ({ exitCode: 2, stdout: '', stderr: 'Snapshot expired' }), async () => ({ exitCode: 0, stdout: '{partial', stderr: '' }), async () => { throw new Error('Process timed out') }]) {
    const f = await fixture({ process })
    const result = await f.run('')
    assert.equal(result.isTextDisplayOnly, true)
    assert.match(result.text, /本地交接未完成/)
    assert.equal(f.submissions.length, 0)
    assert.equal(f.fallthrough, 0)
  }
})

test('unknown arguments and missing target session cannot execute arbitrary commands', async () => {
  const f = await fixture()
  for (const args of ['save', '1; rm -rf /', '--source latest', '-1']) assert.equal((await f.run(args)).isTextDisplayOnly, true)
  assert.equal(f.calls.length, 0)
  const missing = await fixture({ sessionId: 'not-a-session' })
  await missing.run('')
  assert.equal(missing.calls.length, 0)
})

test('panel invokes only the fixed local opener without selecting a source or submitting a prompt', async () => {
  const url = 'http://127.0.0.1:12345/#token'
  const f = await fixture({ process: () => json({ ok: true, ready: true, url, browser: { status: 'dispatched' } }), sessionId: 'not-needed-for-panel' })
  const result = await f.run('panel')
  assert.equal(result.isTextDisplayOnly, true)
  assert.ok(result.text.includes(url))
  assert.deepEqual(f.calls[0], { argv: ['node', 'C:/Plugin with 空格/bin/open-handoff-panel.mjs'], init: { timeoutMs: 15000 } })
  assert.equal(f.submissions.length, 0)
  assert.equal(f.fallthrough, 0)
})

test('panel browser failures retain a ready manual URL and stay local', async () => {
  const url = 'http://127.0.0.1:12345/#token'
  const f = await fixture({ process: () => ({ exitCode: 1, stdout: JSON.stringify({ ok: false, ready: true, url, error: 'Browser opener unavailable' }), stderr: 'Browser opener unavailable' }) })
  const result = await f.run('panel')
  assert.equal(result.isTextDisplayOnly, true)
  assert.match(result.text, /Browser opener unavailable/)
  assert.ok(result.text.includes(url))
  assert.equal(f.submissions.length, 0)
})

test('user-owned names and commands registered later are preserved', async () => {
  const foreign = [{ name: 'handoff', source: 'user' }]
  const conflict = await fixture({ existing: foreign })
  assert.equal(conflict.specs.length, 0)
  assert.match(conflict.logs[0], /同名命令/)
  assert.deepEqual(await conflict.run(''), { text: 'foreign command' })
  assert.equal(conflict.calls.length, 0)
  const replaced = await fixture()
  replaced.setCommands(foreign)
  assert.deepEqual(await replaced.run(''), { text: 'foreign command' })
  assert.equal(replaced.calls.length, 0)
})
