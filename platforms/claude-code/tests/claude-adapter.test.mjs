import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'

import { createSessionRunner, runSession } from '../adapters/claude-code/adapter.mjs'

const SESSION = '550e8400-e29b-41d4-a716-446655440000'
const OTHER = '550e8400-e29b-41d4-a716-446655440001'
const options = (extra = {}) => ({ cwd: process.cwd(), prompt: 'Continue the task.\nKeep $() and `backticks` literal.', sessionId: SESSION, ...extra })
const init = (extra = {}) => ({ type: 'system', subtype: 'init', session_id: SESSION, model: 'claude-sonnet-test', permissionMode: 'dontAsk', ...extra })
const assistant = (blocks, extra = {}) => ({ type: 'assistant', session_id: SESSION, uuid: 'block-uuid', message: { id: 'msg-1', content: blocks }, ...extra })
const text = (value) => ({ type: 'text', text: value })
const result = (extra = {}) => ({ type: 'result', subtype: 'success', session_id: SESSION, is_error: false, result: 'Done.', num_turns: 1, ...extra })

class FakeChild extends EventEmitter {
  constructor({ ignoreTerm = false, neverClose = false } = {}) {
    super()
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.input = ''
    this.kills = []
    this.closed = false
    this.stdin = new Writable({ write: (chunk, encoding, callback) => { this.input += chunk.toString(); callback() } })
    this.ignoreTerm = ignoreTerm
    this.neverClose = neverClose
  }
  emitLines(events, finalNewline = true) {
    this.stdout.write(events.map((item) => JSON.stringify(item)).join('\n') + (finalNewline ? '\n' : ''))
  }
  close(code = 0, signal = null) {
    if (this.closed) return
    this.closed = true
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
  }
  kill(signal) {
    this.kills.push(signal)
    if (!this.neverClose && !(signal === 'SIGTERM' && this.ignoreTerm)) this.close(null, signal)
    return true
  }
}

function harness(scenario, { limits, platform = 'linux', childOptions, supportsName = () => false } = {}) {
  const calls = []
  const children = []
  const runner = createSessionRunner({
    platform,
    supportsName,
    limits: { timeoutMs: 1000, killGraceMs: 20, cleanupTimeoutMs: 100, ...limits },
    spawn: (command, args, spawnOptions) => {
      const child = new FakeChild(childOptions)
      calls.push({ command, args, options: spawnOptions })
      children.push(child)
      setImmediate(() => scenario(child))
      return child
    },
    terminate: (child, signal) => child.kill(signal),
  })
  return { runner, calls, children }
}

function assertClean(child) {
  assert.equal(child.listenerCount('close'), 0)
  assert.equal(child.listenerCount('exit'), 0)
  assert.equal(child.listenerCount('error'), 0)
  assert.equal(child.stdout.listenerCount('data'), 0)
  assert.equal(child.stderr.listenerCount('data'), 0)
}

test('public runSession exists and pre-aborted runs do not spawn a model', async () => {
  assert.equal(typeof runSession, 'function')
  const controller = new AbortController()
  controller.abort()
  const got = await runSession(options({ signal: controller.signal }))
  assert.equal(got.outcome, 'cancelled')
  assert.equal(got.sessionId, SESSION)
  assert.equal(got.counters.modelRequests, null)
})

test('native invocation uses stdin, a new UUID, explicit route, shell:false and no resume flags', async () => {
  const route = { model: 'sonnet', effort: 'high', permissionMode: 'plan' }
  const { runner, calls, children } = harness((child) => {
    child.emitLines([init({ permissionMode: 'plan', effort: 'high' }), assistant([text('Done.')]), result()])
    child.close()
  })
  const events = []
  const got = await runner(options({ executable: '/path with spaces/claude', route, budget: { maxTurns: 7 }, onEvent: (event) => {
    events.push(event)
    if (event.status === 'starting') assert.equal(calls.length, 0)
  } }))
  assert.equal(got.outcome, 'complete')
  assert.equal(got.route.model, 'claude-sonnet-test')
  assert.equal(got.route.permissionMode, 'plan')
  assert.deepEqual(route, { model: 'sonnet', effort: 'high', permissionMode: 'plan' })
  assert.equal(children[0].input, options().prompt)
  assert.deepEqual(calls[0].args, ['--print', '--output-format', 'stream-json', '--verbose', '--input-format', 'text', '--permission-prompts', 'none', '--session-id', SESSION, '--model', 'sonnet', '--effort', 'high', '--permission-mode', 'plan', '--max-turns', '7'])
  assert.equal(calls[0].options.shell, false)
  assert.equal(calls[0].options.cwd, process.cwd())
  assert.equal(calls[0].options.detached, true)
  assert.equal(calls[0].command, '/path with spaces/claude')
  assert.ok(!calls[0].args.some((arg) => ['--resume', '--continue', '--fork-session', '--dangerously-skip-permissions'].includes(arg)))
  assert.deepEqual(events.map((event) => event.kind), ['session', 'session', 'message'])
  assert.equal(events[0].status, 'starting')
  assert.equal(events[0].sessionId, SESSION)
  assert.deepEqual(got.counters, { modelRequests: null, assistantMessages: 1, toolCalls: 0 })
  assert.deepEqual(got.messages, [{ role: 'user', content: options().prompt }, { role: 'assistant', content: 'Done.' }])
  assertClean(children[0])
})

test('handoff titles use an explicit name only on a CLI that advertises the option', async () => {
  for (const supported of [true, false]) {
    let probes = 0
    const { runner, calls, children } = harness(child => { child.emitLines([init(), result()]); child.close() }, { supportsName: () => { probes++; return supported } })
    const prompt = 'handoff-123456789abc\n\nContinue the saved task.'
    const got = await runner(options({ prompt }))
    assert.equal(got.outcome, 'complete')
    assert.equal(probes, 1)
    assert.equal(calls[0].args.includes('--name'), supported)
    if (supported) assert.equal(calls[0].args[calls[0].args.indexOf('--name') + 1], 'handoff-123456789abc')
    assert.equal(children[0].input, prompt)
  }
})

test('new ids are generated independently; native turn budget is never a request count', async () => {
  const { runner, calls } = harness((child) => {
    const id = calls.at(-1).args[calls.at(-1).args.indexOf('--session-id') + 1]
    child.emitLines([result({ session_id: id, num_turns: 23 })])
    child.close()
  })
  const a = await runner({ cwd: process.cwd(), prompt: 'A', budget: { maxTurns: 23 } })
  const b = await runner({ cwd: process.cwd(), prompt: 'B' })
  assert.notEqual(a.sessionId, b.sessionId)
  assert.match(a.sessionId, /^[0-9a-f-]{36}$/)
  assert.equal(a.counters.modelRequests, null)
  assert.equal(a.counters.assistantMessages, 0)
  assert.equal(a.route.permissionMode, 'dontAsk')
  assert.equal(calls[0].command, 'claude')
})

test('split UTF-8 records, CRLF and a final record without newline parse correctly', async () => {
  const { runner } = harness((child) => {
    const bytes = Buffer.from([init(), assistant([text('继续 🐟')]), result({ result: '继续 🐟' })].map(JSON.stringify).join('\r\n'))
    for (let index = 0; index < bytes.length; index += 3) child.stdout.write(bytes.subarray(index, index + 3))
    child.close()
  })
  const got = await runner(options())
  assert.equal(got.outcome, 'complete')
  assert.equal(got.messages.at(-1).content, '继续 🐟')
})

test('assistant blocks sharing one message id and repeated tool records are de-duplicated', async () => {
  const tool = { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'sample.txt' } }
  const { runner } = harness((child) => {
    child.emitLines([
      init(), assistant([text('Checking.')]), assistant([tool], { uuid: 'other-block' }), assistant([text('Checking.'), tool]),
      { type: 'user', session_id: SESSION, message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'File contents' }] } },
      assistant([text('Done.')], { message: { id: 'msg-2', content: [text('Done.')] } }), result({ usage: { input_tokens: 42 }, num_turns: 999 }),
    ])
    child.close()
  })
  const events = []
  const got = await runner(options({ onEvent: (event) => events.push(event) }))
  assert.equal(got.outcome, 'complete')
  assert.deepEqual(got.counters, { modelRequests: null, assistantMessages: 2, toolCalls: 1 })
  assert.equal(events.filter((event) => event.kind === 'tool').length, 1)
  assert.equal(events.find((event) => event.kind === 'usage').nativeTurns, 999)
  assert.equal(got.messages.filter((message) => message.content === 'Checking.').length, 1)
  assert.deepEqual(got.messages.find((message) => message.role === 'tool'), { role: 'tool', content: 'File contents' })
})

test('error_max_turns requests handoff for either native exit code', async () => {
  for (const exitCode of [0, 1]) {
    const { runner } = harness((child) => {
      child.emitLines([init(), result({ subtype: 'error_max_turns', is_error: true, errors: ['Reached native turn budget'], result: undefined })])
      child.close(exitCode)
    })
    const got = await runner(options({ budget: { maxTurns: 2 } }))
    assert.equal(got.outcome, 'handoff')
    assert.equal(got.reason, 'error_max_turns')
    assert.equal(got.counters.modelRequests, null)
  }
})

test('exact session limit code in structured failure or failing stderr requests handoff', async () => {
  const fixtures = [
    { events: [result({ subtype: 'error_during_execution', is_error: true, errors: ['upstream: session_turn_limit_exceeded'], result: undefined })], exit: 1 },
    { events: [{ type: 'error', error: { code: 'session_turn_limit_exceeded' } }], exit: 0 },
    { events: [assistant([], { error: 'session_turn_limit_exceeded' })], exit: 1 },
    { stderr: 'Provider rejected request: session_turn_limit_exceeded\n', exit: 1 },
  ]
  for (const fixture of fixtures) {
    const { runner } = harness((child) => {
      if (fixture.events) child.emitLines(fixture.events)
      if (fixture.stderr) child.stderr.write(fixture.stderr)
      child.close(fixture.exit)
    })
    assert.equal((await runner(options())).outcome, 'handoff')
  }
})

test('quota, authentication, rate limit, budget and generic errors do not rotate', async () => {
  for (const message of ['rate_limit_error', 'authentication_failed', 'insufficient_quota', 'billing_error', 'session_turn_limit_exceeded_suffix', 'xsession_turn_limit_exceeded', 'Maximum turns maybe reached', 'session_turn_limit_exceeded: account quota']) {
    const { runner } = harness((child) => {
      child.emitLines([result({ subtype: 'error_during_execution', is_error: true, errors: [message], result: undefined })])
      child.close(1)
    })
    assert.equal((await runner(options())).outcome, 'error', message)
  }
  const { runner } = harness((child) => {
    child.emitLines([result({ subtype: 'error_max_budget_usd', is_error: true, errors: ['Budget exceeded'], result: undefined })])
    child.close(1)
  })
  assert.equal((await runner(options())).outcome, 'error')
})

test('ordinary assistant text mentioning an error marker stays a successful response', async () => {
  const message = 'The docs mention session_turn_limit_exceeded; no error occurred.'
  const { runner } = harness((child) => { child.emitLines([assistant([text(message)]), result({ result: message })]); child.close() })
  assert.equal((await runner(options())).outcome, 'complete')
})

test('missing terminal result, malformed JSON, scalar JSON and invalid UTF-8 are errors', async () => {
  for (const raw of ['', JSON.stringify(init()) + '\n', 'not json\n', '[]\n', '{"type":"assistant","message":{}}\n', Buffer.from([0xff, 0xfe])]) {
    const { runner, children } = harness((child) => { child.stdout.write(raw); child.close() })
    const got = await runner(options())
    assert.equal(got.outcome, 'error')
    assert.ok(['missing_result', 'malformed_output'].includes(got.reason), got.reason)
    assertClean(children[0])
  }
})

test('another session id and a changed permission mode are rejected and terminated', async () => {
  for (const event of [init({ session_id: OTHER }), init({ permissionMode: 'bypassPermissions' })]) {
    const { runner, children } = harness((child) => child.emitLines([event]))
    const got = await runner(options())
    assert.equal(got.outcome, 'error')
    assert.equal(got.sessionId, SESSION)
    assert.ok(['session_mismatch', 'route_mismatch'].includes(got.reason))
    assert.deepEqual(children[0].kills, ['SIGTERM'])
    assertClean(children[0])
  }
})

test('unsupported routes, unsafe permissions, invalid budgets and invalid IDs fail before spawn', async () => {
  const { runner, calls } = harness(() => assert.fail('must not spawn'))
  for (const extra of [
    { route: { provider: 'another-provider' } }, { route: { sandbox: 'danger-full-access' } }, { route: { model: '--resume' } },
    { route: { effort: 'unsupported' } }, { route: { permissionMode: 'unknown' } }, { route: { permissionMode: 'bypassPermissions' } },
    { budget: { modelRequests: 100 } }, { budget: { maxTurns: 0 } }, { budget: { maxTurns: 2.5 } }, { sessionId: 'previous-non-UUID-session' },
    { onEvent: 'not a function' }, { signal: {} }, { prompt: '' },
    { sessionId: SESSION, sourceSessionId: SESSION },
  ]) assert.equal((await runner(options(extra))).outcome, 'error')
  assert.equal(calls.length, 0)
})

test('callback failure cleans up and retains known session and actual route', async () => {
  const { runner, children } = harness((child) => child.emitLines([init()]))
  const got = await runner(options({ onEvent: (event) => { if (event.status !== 'starting') throw new Error('durable store unavailable') } }))
  assert.equal(got.outcome, 'error')
  assert.equal(got.reason, 'callback_failed')
  assert.match(got.error, /durable store unavailable/)
  assert.equal(got.sessionId, SESSION)
  assert.equal(got.route.model, 'claude-sonnet-test')
  assert.deepEqual(children[0].kills, ['SIGTERM'])
  assertClean(children[0])
})

test('async callbacks are rejected without unhandled rejection', async () => {
  const { runner } = harness((child) => child.emitLines([init()]))
  const got = await runner(options({ onEvent: async () => { throw new Error('async callback') } }))
  assert.equal(got.reason, 'callback_failed')
})

test('abort after initialization terminates the owned process and removes listeners', async () => {
  const controller = new AbortController()
  const { runner, children } = harness((child) => child.emitLines([init()]))
  const got = await runner(options({ signal: controller.signal, onEvent: (event) => { if (event.status !== 'starting') controller.abort() } }))
  assert.equal(got.outcome, 'cancelled')
  assert.equal(got.sessionId, SESSION)
  assert.deepEqual(children[0].kills, ['SIGTERM'])
  assertClean(children[0])
})

test('timeout escalates termination when SIGTERM is ignored', async () => {
  const { runner, children } = harness(() => {}, { limits: { timeoutMs: 15, killGraceMs: 10 }, childOptions: { ignoreTerm: true } })
  const got = await runner(options())
  assert.equal(got.outcome, 'error')
  assert.equal(got.reason, 'timeout')
  assert.deepEqual(children[0].kills, ['SIGTERM', 'SIGKILL'])
  assertClean(children[0])
})

test('unconfirmed termination is an error and cannot hand off', async () => {
  const { runner, children } = harness(() => {}, { limits: { timeoutMs: 10, killGraceMs: 5, cleanupTimeoutMs: 30 }, childOptions: { neverClose: true } })
  const got = await runner(options())
  assert.equal(got.outcome, 'error')
  assert.equal(got.reason, 'cleanup_timeout')
  assertClean(children[0])
})

test('output, line, prompt, message and event bounds fail visibly', async () => {
  const scenarios = [
    { limits: { maxOutputBytes: 15 }, write: (child) => child.stdout.write(' '.repeat(16)), reason: 'output_limit' },
    { limits: { maxLineBytes: 15 }, write: (child) => child.stdout.write(' '.repeat(16)), reason: 'line_limit' },
    { limits: { maxMessages: 1 }, write: (child) => child.emitLines([assistant([text('text')])]), reason: 'message_limit' },
    { limits: { maxEvents: 1 }, write: (child) => child.emitLines([init(), result()]), reason: 'event_limit' },
    { limits: { maxOutputBytes: 15 }, write: (child) => child.stderr.write(' '.repeat(16)), reason: 'output_limit' },
  ]
  for (const item of scenarios) {
    const { runner } = harness(item.write, { limits: item.limits })
    const got = await runner(options())
    assert.equal(got.reason, item.reason)
    assert.equal(got.outcome, 'error')
  }
  const { runner, calls } = harness(() => {}, { limits: { maxPromptBytes: 2 } })
  assert.equal((await runner(options())).reason, 'prompt_limit')
  assert.equal(calls.length, 0)
})

test('spawn throw and emitted ENOENT are returned without losing reserved session ID', async () => {
  const runner = createSessionRunner({ spawn: () => { throw new Error('missing executable') } })
  assert.equal((await runner(options())).reason, 'spawn_error')
  const { runner: emitted, children } = harness((child) => {
    child.emit('error', Object.assign(new Error('no such program'), { code: 'ENOENT' }))
  })
  const got = await emitted(options())
  assert.equal(got.reason, 'spawn_error')
  assert.equal(got.sessionId, SESSION)
  assertClean(children[0])
})

test('native signal and nonzero status override a nominal successful result', async () => {
  for (const [code, signal] of [[2, null], [null, 'SIGKILL']]) {
    const { runner } = harness((child) => { child.emitLines([result()]); child.close(code, signal) })
    assert.equal((await runner(options())).outcome, 'error')
  }
})

test('pre-spawn persistence callback failure prevents all child work', async () => {
  const { runner, calls } = harness(() => assert.fail('must not launch'))
  const got = await runner(options({ onEvent: () => { throw new Error('could not persist target') } }))
  assert.equal(got.reason, 'callback_failed')
  assert.equal(got.sessionId, SESSION)
  assert.equal(calls.length, 0)
})

test('distinct identical text blocks remain present while assistant message count stays one', async () => {
  const { runner } = harness((child) => {
    child.emitLines([assistant([text('Again')], { uuid: 'block-a' }), assistant([text('Again')], { uuid: 'block-b' }), result({ result: 'AgainAgain' })])
    child.close()
  })
  const got = await runner(options())
  assert.equal(got.outcome, 'complete')
  assert.equal(got.counters.assistantMessages, 1)
  assert.deepEqual(got.messages.filter((message) => message.role === 'assistant').map((message) => message.content), ['Again', 'Again'])
})

test('stdin and stream errors terminate with an error result', async () => {
  for (const [stream, reason] of [['stdin', 'stdin_error'], ['stdout', 'stdout_error'], ['stderr', 'stderr_error']]) {
    const { runner, children } = harness((child) => child[stream].emit('error', new Error('broken pipe')))
    const got = await runner(options())
    assert.equal(got.reason, reason)
    assert.equal(got.outcome, 'error')
    assertClean(children[0])
  }
})

test('exited child with open pipes is terminated after a bounded drain interval', async () => {
  const { runner, children } = harness((child) => child.emit('exit', 0, null), { limits: { cleanupTimeoutMs: 20 } })
  const got = await runner(options())
  assert.equal(got.reason, 'pipe_timeout')
  assert.deepEqual(children[0].kills, ['SIGTERM'])
  assertClean(children[0])
})

test('terminal results do not hide trailing protocol failures or account errors', async () => {
  const malformed = harness((child) => { child.emitLines([result()]); child.stdout.write('garbage'); child.close() })
  assert.equal((await malformed.runner(options())).reason, 'malformed_output')
  const duplicate = harness((child) => { child.emitLines([result(), result()]); child.close() })
  assert.equal((await duplicate.runner(options())).reason, 'multiple_results')
  const account = harness((child) => {
    child.emitLines([result({ subtype: 'error_max_turns', is_error: true, result: undefined })])
    child.stderr.write('authentication_failed')
    child.close(1)
  })
  assert.equal((await account.runner(options())).outcome, 'error')
})

test('retained stderr is bounded and trailing truncated UTF-8 is malformed', async () => {
  const tail = harness((child) => { child.stderr.write('a long prefix ending42'); child.close(1) }, { limits: { maxStderrBytes: 8 } })
  assert.equal((await tail.runner(options())).error, 'ending42')
  const utf8 = harness((child) => { child.stdout.write(Buffer.from([0xf0, 0x9f])); child.close() })
  assert.equal((await utf8.runner(options())).reason, 'malformed_output')
})

test('Windows shims fail with a clear limitation and native exe needs no shell', async () => {
  const { runner, calls } = harness((child) => { child.emitLines([result()]); child.close() }, { platform: 'win32' })
  for (const executable of ['C:\\tools\\claude.cmd', 'claude.BAT', 'claude.ps1']) {
    const got = await runner(options({ executable }))
    assert.equal(got.reason, 'windows_shim_unsupported')
    assert.match(got.error, /native claude.exe/)
  }
  assert.equal(calls.length, 0)
  assert.equal((await runner(options({ executable: 'C:\\tools\\claude.exe' }))).outcome, 'complete')
  assert.equal(calls[0].options.shell, false)
  assert.equal(calls[0].options.detached, false)
})
