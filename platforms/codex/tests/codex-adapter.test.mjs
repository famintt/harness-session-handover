import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import { createCodexAdapter, runSession } from '../adapters/codex/adapter.mjs'

const THREAD = 'thread-fresh'
const SESSION = 'session-fresh'
const TURN = 'turn-1'
const initial = () => ({ cwd: process.cwd(), prompt: 'Continue the authorized work', route: {} })
const completed = (status = 'completed', error = null, items = []) => ({
  method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, status, error, items } },
})
const item = (id, text = 'done', type = 'agentMessage') => ({ id, type, text })
const itemNotification = (entry, method = 'item/completed', overrides = {}) => ({
  method, params: { threadId: THREAD, turnId: TURN, item: entry, ...overrides },
})

/** In-memory child, real Node streams; no shell, external executable, or model. */
class FakeChild extends EventEmitter {
  constructor(handle, config = {}) {
    super()
    this.requests = []
    this.kills = []
    this.ended = false
    this.closed = false
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.stdin = new Writable({
      write: (data, _encoding, callback) => {
        for (const line of data.toString().trim().split('\n')) {
          const message = JSON.parse(line)
          this.requests.push(message)
          queueMicrotask(() => {
            try { handle(message, this) } catch (error) { this.emit('error', error) }
          })
        }
        callback()
      },
      final: (callback) => {
        this.ended = true
        callback()
        if (!config.hangOnEnd) queueMicrotask(() => this.close(config.exitCode ?? 0))
      },
    })
    this.kill = (signal) => {
      this.kills.push(signal)
      if (!config.ignoreKills) queueMicrotask(() => this.close(null, signal))
      return true
    }
  }
  wire(message, pieces) {
    const data = Buffer.from(`${JSON.stringify(message)}\n`)
    if (pieces) {
      for (let index = 0; index < data.length; index += pieces) this.stdout.write(data.subarray(index, index + pieces))
    } else this.stdout.write(data)
  }
  reply(request, result) { this.wire({ id: request.id, result }) }
  rpcError(request, error) { this.wire({ id: request.id, error }) }
  close(code = 0, signal = null) {
    if (this.closed) return
    this.closed = true
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
  }
}

function rig(onTurn, { limits = {}, config = {}, before, platform = 'linux', onOther } = {}) {
  let child
  const calls = []
  const adapter = createCodexAdapter({
    platform,
    limits: {
      rpcTimeoutMs: 150, sessionTimeoutMs: 1000, interruptTimeoutMs: 100,
      shutdownTimeoutMs: 10, killTimeoutMs: 10, ...limits,
    },
    spawn: (...args) => {
      calls.push(args)
      child = new FakeChild((request, proc) => {
        if (before?.(request, proc)) return
        if (request.method === 'initialize') proc.reply(request, { userAgent: 'fake' })
        else if (request.method === 'initialized') return
        else if (request.method === 'thread/start') {
          proc.reply(request, {
            thread: { id: THREAD, sessionId: SESSION, modelProvider: request.params.modelProvider ?? 'test-provider' },
            model: request.params.model ?? 'test-model', reasoningEffort: 'medium',
            approvalPolicy: request.params.approvalPolicy, sandbox: request.params.sandbox,
          })
        } else if (request.method === 'turn/start') {
          proc.reply(request, { turn: { id: TURN, status: 'inProgress' } })
          queueMicrotask(() => onTurn?.(proc, request))
        } else onOther?.(request, proc)
      }, config)
      return child
    },
  })
  return { run: adapter.runSession, calls, get child() { return child } }
}

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('exports default async entry and performs official handshake with a fresh thread and explicit route', async () => {
  assert.equal(typeof runSession, 'function')
  const events = []
  const rigged = rig((proc) => {
    proc.wire(itemNotification(item('a', '你好 🌊')), 1)
    proc.wire(itemNotification(item('a', '你好 🌊'))) // retransmission, not another model request
    proc.wire(completed())
  })
  const route = { model: 'model-x', provider: 'gateway-x', effort: 'high', sandbox: 'workspace-write', approvalPolicy: 'never' }
  const result = await rigged.run({ ...initial(), sourceSessionId: 'source-old', route, executable: '/path with spaces/codex', onEvent: (event) => events.push(event) })
  assert.equal(result.outcome, 'complete')
  assert.equal(result.sessionId, SESSION)
  assert.deepEqual(result.route, route)
  assert.deepEqual(result.counters, { modelRequests: null, assistantMessages: 1, toolCalls: 0 })
  assert.deepEqual(result.messages, [{ role: 'user', content: initial().prompt }, { role: 'assistant', content: '你好 🌊' }])
  assert.deepEqual(rigged.calls[0].slice(0, 2), ['/path with spaces/codex', ['app-server', '--listen', 'stdio://']])
  assert.equal(rigged.calls[0][2].shell, false)
  assert.equal(rigged.calls[0][2].cwd, process.cwd())
  assert.deepEqual(rigged.child.requests.map((request) => request.method), ['initialize', 'initialized', 'thread/start', 'turn/start'])
  assert.equal(rigged.child.requests[2].params.modelProvider, 'gateway-x')
  assert.equal(rigged.child.requests[3].params.effort, 'high')
  assert.equal(rigged.child.requests[3].params.model, 'model-x')
  assert.equal(rigged.child.requests[3].params.approvalPolicy, 'never')
  assert.deepEqual(rigged.child.requests[3].params.sandboxPolicy, {
    type: 'workspaceWrite', writableRoots: [process.cwd()], networkAccess: false,
  })
  assert.equal(rigged.child.requests.some((request) => /resume|fork|config.*write/.test(request.method)), false)
  assert.deepEqual(events[0], { kind: 'session', sessionId: SESSION, threadId: THREAD, route })
  assert.equal(rigged.child.ended, true)
  assert.equal(rigged.child.closed, true)
})

test('omitted budget is disabled and permissions use documented safe local defaults', async () => {
  const rigged = rig((proc) => {
    for (let index = 0; index < 6; index++) proc.wire(itemNotification(item(`a-${index}`)))
    proc.wire(completed())
  })
  const result = await rigged.run(initial())
  assert.equal(result.outcome, 'complete')
  assert.deepEqual(result.route, { model: 'test-model', provider: 'test-provider', effort: 'medium', approvalPolicy: 'never', sandbox: 'read-only' })
  assert.equal(result.counters.assistantMessages, 6)
  assert.equal(rigged.child.requests.some((request) => request.method === 'turn/interrupt'), false)
})

test('sets the handoff title on the new thread before starting model work', async () => {
  const title = 'handoff-123456789abc'
  const rigged = rig(proc => proc.wire(completed()), {
    onOther(request, proc) {
      assert.equal(request.method, 'thread/name/set')
      assert.deepEqual(request.params, { threadId: THREAD, name: title })
      proc.reply(request, {})
    },
  })
  const result = await rigged.run({ ...initial(), title })
  assert.equal(result.outcome, 'complete')
  assert.equal(result.titleStatus, 'applied')
  assert.deepEqual(rigged.child.requests.map(request => request.method), ['initialize', 'initialized', 'thread/start', 'thread/name/set', 'turn/start'])
})

test('older servers that cannot name a fresh thread still continue once', async () => {
  for (const error of [
    { code: -32601, message: 'Method not found' },
    { code: -32600, message: 'unknown variant `thread/name/set`, expected a supported method' },
    { code: -32600, message: 'no rollout found for thread thread-fresh' },
  ]) {
    const rigged = rig(proc => proc.wire(completed()), {
      onOther(request, proc) { proc.rpcError(request, error) },
    })
    const result = await rigged.run({ ...initial(), title: 'handoff-123456789abc' })
    assert.equal(result.outcome, 'complete')
    assert.equal(result.titleStatus, 'unsupported')
    assert.equal(rigged.child.requests.filter(request => request.method === 'thread/start').length, 1)
    assert.equal(rigged.child.requests.filter(request => request.method === 'turn/start').length, 1)
  }
})

test('naming errors other than a missing method stop before model work', async () => {
  const rigged = rig(() => assert.fail('a failed rename must not start a turn'), {
    onOther(request, proc) { proc.rpcError(request, { code: -32000, message: 'Unable to save name' }) },
  })
  const result = await rigged.run({ ...initial(), title: 'handoff-123456789abc' })
  assert.equal(result.outcome, 'error')
  assert.equal(rigged.child.requests.some(request => request.method === 'turn/start'), false)
})

test('counts unique observed tool items and completed assistant messages, never deltas/reasoning/retries', async () => {
  const rigged = rig((proc) => {
    proc.wire(itemNotification(item('wrong', 'foreign'), 'item/completed', { threadId: 'foreign-thread' }))
    proc.wire(itemNotification(item('wrong-turn'), 'item/completed', { turnId: 'other-turn' }))
    proc.wire(itemNotification({ id: 'tool-1', type: 'commandExecution', command: 'safe', status: 'inProgress' }, 'item/started'))
    proc.wire(itemNotification({ id: 'tool-1', type: 'commandExecution', command: 'safe', status: 'completed', aggregatedOutput: 'ok' }))
    proc.wire(itemNotification({ id: 'tool-1', type: 'commandExecution', command: 'safe', status: 'completed', aggregatedOutput: 'ok' }))
    proc.wire(itemNotification({ id: 'r', type: 'reasoning', summary: [] }))
    proc.wire({ method: 'item/agentMessage/delta', params: { threadId: THREAD, turnId: TURN, itemId: 'a', delta: 'partial' } })
    proc.wire({ method: 'error', params: { threadId: THREAD, turnId: TURN, willRetry: true, error: { message: 'retrying' } } })
    proc.wire(itemNotification(item('a', 'authoritative final text')))
    proc.wire(completed())
  })
  const result = await rigged.run(initial())
  assert.equal(result.outcome, 'complete')
  assert.deepEqual(result.counters, { modelRequests: null, assistantMessages: 1, toolCalls: 1 })
  assert.equal(result.messages.filter((message) => message.role === 'tool').length, 1)
  assert.equal(result.messages.at(-1).content, 'authoritative final text')
})

test('maxMessages interrupts once and waits for matching turn/completed before cleanup/return', async () => {
  const interruption = deferred()
  const rigged = rig((proc) => {
    proc.wire(itemNotification(item('a')))
    proc.wire(itemNotification(item('a')))
  }, { onOther: (request, proc) => {
    if (request.method === 'turn/interrupt') {
      proc.reply(request, {})
      interruption.resolve(request)
    }
  } })
  let returned = false
  const work = rigged.run({ ...initial(), budget: { maxMessages: 1 } }).then((value) => { returned = true; return value })
  const request = await interruption.promise
  assert.deepEqual(request.params, { threadId: THREAD, turnId: TURN })
  await tick()
  assert.equal(returned, false)
  assert.equal(rigged.child.ended, false)
  rigged.child.wire({ ...completed('interrupted'), params: { threadId: THREAD, turn: { id: 'not-our-turn', status: 'interrupted' } } })
  await tick()
  assert.equal(returned, false)
  rigged.child.wire(completed('interrupted'))
  const result = await work
  assert.equal(result.outcome, 'handoff')
  assert.equal(result.reason, 'max_messages')
  assert.equal(rigged.child.requests.filter((entry) => entry.method === 'turn/interrupt').length, 1)
  assert.equal(rigged.child.closed, true)
})

test('handles turn/started and item events before turn/start RPC response', async () => {
  const rigged = rig(null, { before: (request, proc) => {
    if (request.method !== 'turn/start') return false
    proc.wire({ method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN } } })
    proc.wire(itemNotification(item('a', 'early')))
    proc.reply(request, { turn: { id: TURN } })
    proc.wire(completed())
    return true
  } })
  const result = await rigged.run(initial())
  assert.equal(result.outcome, 'complete')
  assert.equal(result.counters.assistantMessages, 1)
})

test('only specific upstream session exhaustion returns handoff; account quota/rate/auth remain errors', async (t) => {
  for (const [label, error, expected] of [
    ['session', { message: 'upstream: session_turn_limit_exceeded', codexErrorInfo: 'badRequest' }, 'handoff'],
    ['quota', { message: 'usage exceeded', codexErrorInfo: 'usageLimitExceeded' }, 'error'],
    ['rate', { code: 429, message: 'session_turn_limit_exceeded' }, 'error'],
    ['auth', { message: 'session_turn_limit_exceeded', codexErrorInfo: 'unauthorized' }, 'error'],
    ['context', { message: 'context full', codexErrorInfo: 'contextWindowExceeded' }, 'error'],
  ]) {
    await t.test(label, async () => {
      const rigged = rig((proc) => proc.wire(completed('failed', error)))
      const result = await rigged.run(initial())
      assert.equal(result.outcome, expected)
      assert.equal(rigged.child.closed, true)
    })
  }
})

test('text in successful transcript or stderr cannot impersonate session exhaustion', async () => {
  const rigged = rig((proc) => {
    proc.stderr.write('session_turn_limit_exceeded\n')
    proc.wire(itemNotification(item('a', 'Example error: session_turn_limit_exceeded')))
    proc.wire(completed())
  })
  assert.equal((await rigged.run(initial())).outcome, 'complete')
})

test('RPC session exhaustion classified without parsing diagnostic stderr', async () => {
  const rigged = rig(null, { before: (request, proc) => {
    if (request.method !== 'turn/start') return false
    proc.rpcError(request, { code: -32000, message: 'session_turn_limit_exceeded' })
    return true
  } })
  const result = await rigged.run(initial())
  assert.equal(result.outcome, 'handoff')
  assert.equal(result.reason, 'session_turn_limit_exceeded')
})

test('approvals are declined, permission grants empty, and task never reported complete', async (t) => {
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'mcpServer/elicitation/request']) {
    await t.test(method, async () => {
      const rigged = rig((proc) => proc.wire({ id: 'approval-1', method, params: { threadId: THREAD, turnId: TURN } }), { onOther: (request, proc) => {
        if (request.method === 'turn/interrupt') { proc.reply(request, {}); proc.wire(completed('interrupted')) }
      } })
      const result = await rigged.run({ ...initial(), route: { approvalPolicy: 'on-request' } })
      assert.equal(result.outcome, 'error')
      assert.equal(result.reason, 'approval_required')
      const reply = rigged.child.requests.find((entry) => entry.id === 'approval-1')
      if (method === 'item/permissions/requestApproval') assert.deepEqual(reply.result, { permissions: {}, scope: 'turn' })
      else if (method === 'mcpServer/elicitation/request') assert.deepEqual(reply.result, { action: 'decline', content: null })
      else assert.deepEqual(reply.result, { decision: 'decline' })
    })
  }
})

test('observer persistence error prevents turn/start and closes child', async () => {
  const rigged = rig(() => assert.fail('model turn must not be started'))
  const result = await rigged.run({ ...initial(), onEvent: (event) => {
    if (event.kind === 'session') throw new Error('disk full')
  } })
  assert.equal(result.outcome, 'error')
  assert.equal(result.reason, 'observer_error')
  assert.match(result.error.message, /disk full/)
  assert.equal(rigged.child.requests.some((entry) => entry.method === 'turn/start'), false)
  assert.equal(rigged.child.closed, true)
})

test('observer async callback is rejected and cannot leak an unhandled Promise', async () => {
  const rigged = rig()
  const result = await rigged.run({ ...initial(), onEvent: async () => { throw new Error('not synchronous') } })
  assert.equal(result.outcome, 'error')
  assert.equal(result.reason, 'observer_error')
})

test('aborted signal before spawn returns cancelled without creating any child', async () => {
  const controller = new AbortController()
  controller.abort()
  const rigged = rig()
  const result = await rigged.run({ ...initial(), signal: controller.signal })
  assert.equal(result.outcome, 'cancelled')
  assert.equal(rigged.calls.length, 0)
})

test('abort during turn interrupts, drains completion, and removes its listener', async () => {
  const controller = new AbortController()
  const ready = deferred()
  const rigged = rig(() => ready.resolve(), { onOther: (request, proc) => {
    if (request.method === 'turn/interrupt') { proc.reply(request, {}); proc.wire(completed('interrupted')) }
  } })
  const work = rigged.run({ ...initial(), signal: controller.signal })
  await ready.promise
  controller.abort()
  const result = await work
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.reason, 'aborted')
  assert.equal(rigged.child.closed, true)
})

test('abort while turn/start awaits response still interrupts the eventual active turn', async () => {
  const controller = new AbortController()
  const ready = deferred()
  let startRequest
  const rigged = rig(null, { before: (request) => {
    if (request.method !== 'turn/start') return false
    startRequest = request
    ready.resolve()
    return true
  }, onOther: (request, proc) => {
    if (request.method === 'turn/interrupt') { proc.reply(request, {}); proc.wire(completed('interrupted')) }
  } })
  const work = rigged.run({ ...initial(), signal: controller.signal })
  await ready.promise
  controller.abort()
  rigged.child.reply(startRequest, { turn: { id: TURN } })
  const result = await work
  assert.equal(result.outcome, 'cancelled')
  assert.equal(rigged.child.requests.some((request) => request.method === 'turn/interrupt'), true)
})

test('spawn failure, death and invalid JSONL return errors with cleanup', async (t) => {
  await t.test('throws', async () => {
    const adapter = createCodexAdapter({ spawn: () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }) } })
    const result = await adapter.runSession(initial())
    assert.equal(result.outcome, 'error')
    assert.match(result.error.message, /not found/)
  })
  await t.test('async spawn error', async () => {
    const rigged = rig(null, { before: (request, proc) => {
      if (request.method !== 'initialize') return false
      proc.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
      proc.close(-2)
      return true
    } })
    const result = await rigged.run(initial())
    assert.equal(result.outcome, 'error')
    assert.equal(result.reason, 'spawn_error')
  })
  await t.test('premature exit', async () => {
    const rigged = rig((proc) => proc.close(7))
    const result = await rigged.run(initial())
    assert.equal(result.outcome, 'error')
    assert.equal(result.reason, 'process_exit')
  })
  await t.test('invalid JSON', async () => {
    const rigged = rig((proc) => proc.stdout.write('not json\n'))
    const result = await rigged.run(initial())
    assert.equal(result.reason, 'protocol_error')
    assert.equal(rigged.child.closed, true)
  })
})

test('handshake timeout and missing interrupted completion are bounded errors', async (t) => {
  await t.test('RPC deadline', async () => {
    const rigged = rig(null, { limits: { rpcTimeoutMs: 20 }, before: (request) => request.method === 'initialize' })
    const result = await rigged.run(initial())
    assert.equal(result.reason, 'rpc_timeout')
    assert.equal(rigged.child.closed, true)
  })
  await t.test('interrupt deadline', async () => {
    const rigged = rig((proc) => proc.wire(itemNotification(item('a'))), {
      limits: { interruptTimeoutMs: 20 },
      onOther: (request, proc) => { if (request.method === 'turn/interrupt') proc.reply(request, {}) },
    })
    const result = await rigged.run({ ...initial(), budget: { maxMessages: 1 } })
    assert.equal(result.outcome, 'error')
    assert.equal(result.reason, 'interrupt_timeout')
    assert.equal(rigged.child.closed, true)
  })
})

test('local session watchdog interrupts before bounded shutdown', async () => {
  const rigged = rig(() => {}, { limits: { sessionTimeoutMs: 20 }, onOther: (request, proc) => {
    if (request.method === 'turn/interrupt') { proc.reply(request, {}); proc.wire(completed('interrupted')) }
  } })
  const result = await rigged.run(initial())
  assert.equal(result.outcome, 'error')
  assert.equal(result.reason, 'session_timeout')
  assert.ok(result.error)
})

test('shutdown escalates and waits; failed cleanup cannot masquerade as completion', async (t) => {
  await t.test('needs termination', async () => {
    const rigged = rig((proc) => proc.wire(completed()), { config: { hangOnEnd: true } })
    const result = await rigged.run(initial())
    assert.equal(result.outcome, 'complete')
    assert.deepEqual(rigged.child.kills, ['SIGTERM'])
    assert.equal(rigged.child.closed, true)
  })
  await t.test('will not die', async () => {
    const rigged = rig((proc) => proc.wire(completed()), { config: { hangOnEnd: true, ignoreKills: true } })
    const result = await rigged.run(initial())
    assert.equal(result.outcome, 'error')
    assert.equal(result.reason, 'cleanup_failed')
    assert.deepEqual(rigged.child.kills, ['SIGTERM', 'SIGKILL'])
    rigged.child.close() // owned test-stream cleanup
  })
  await t.test('nonzero after completion', async () => {
    const rigged = rig((proc) => proc.wire(completed()), { config: { exitCode: 9 } })
    assert.equal((await rigged.run(initial())).outcome, 'error')
  })
})

test('stdout/line/transcript/event bounds fail visibly rather than silently truncating', async (t) => {
  for (const [name, limits, write] of [
    ['line_limit', { maxLineBytes: 300 }, (proc) => proc.stdout.write('x'.repeat(301))],
    ['output_limit', { maxOutputBytes: 800 }, (proc) => proc.stderr.write('x'.repeat(801))],
    ['transcript_limit', { maxTranscriptBytes: 100 }, (proc) => proc.wire(itemNotification(item('a', 'x'.repeat(101))))],
    ['event_limit', { maxEvents: 5 }, (proc) => { for (let i = 0; i < 6; i++) proc.wire({ method: 'unused', params: {} }) }],
  ]) {
    await t.test(name, async () => {
      const rigged = rig(write, { limits })
      const result = await rigged.run(initial())
      assert.equal(result.outcome, 'error')
      assert.equal(result.reason, name)
      assert.equal(rigged.child.closed, true)
    })
  }
})

test('refuses broader or changed server route instead of silently escalating', async () => {
  const rigged = rig(null, { before: (request, proc) => {
    if (request.method !== 'thread/start') return false
    proc.reply(request, { thread: { id: THREAD }, sandbox: { type: 'dangerFullAccess' } })
    return true
  } })
  const result = await rigged.run(initial())
  assert.equal(result.reason, 'route_mismatch')
  assert.equal(rigged.child.requests.some((request) => request.method === 'turn/start'), false)
})

test('Windows command shims are explicitly unsupported and never invoke a shell', async () => {
  const rigged = rig(null, { platform: 'win32' })
  const result = await rigged.run({ ...initial(), executable: 'C:/a b/codex.cmd' })
  assert.equal(result.reason, 'windows_shim_unsupported')
  assert.equal(rigged.calls.length, 0)
})

test('final turn snapshot is authoritative and does not interrupt an already completed turn', async () => {
  const rigged = rig((proc) => proc.wire(completed('completed', null, [item('a', 'final snapshot')])))
  const result = await rigged.run({ ...initial(), budget: { maxMessages: 1 } })
  assert.equal(result.outcome, 'complete')
  assert.equal(result.counters.assistantMessages, 1)
  assert.equal(result.messages.at(-1).content, 'final snapshot')
  assert.equal(rigged.child.requests.some((request) => request.method === 'turn/interrupt'), false)
})

test('fatal upstream notification is retained until its matching failed completion', async () => {
  const rigged = rig((proc) => {
    proc.wire({ method: 'error', params: { threadId: THREAD, turnId: TURN, willRetry: false,
      error: { message: 'session_turn_limit_exceeded' } } })
    proc.wire(completed('failed'))
  })
  const result = await rigged.run(initial())
  assert.equal(result.outcome, 'handoff')
  assert.equal(result.reason, 'session_turn_limit_exceeded')
})

test('unknown interactive server requests are rejected and stop the run', async () => {
  const rigged = rig((proc) => proc.wire({ id: 'input', method: 'item/tool/requestUserInput', params: { threadId: THREAD, turnId: TURN } }), {
    onOther: (request, proc) => {
      if (request.method === 'turn/interrupt') { proc.reply(request, {}); proc.wire(completed('interrupted')) }
    },
  })
  const result = await rigged.run(initial())
  assert.equal(result.outcome, 'error')
  assert.equal(result.reason, 'approval_required')
  assert.equal(rigged.child.requests.find((request) => request.id === 'input').error.code, -32601)
})

test('denied approval cannot be disguised as a session-limit handoff', async () => {
  const rigged = rig((proc) => proc.wire({ id: 'approval', method: 'item/fileChange/requestApproval', params: { threadId: THREAD, turnId: TURN } }), {
    onOther: (request, proc) => {
      if (request.method === 'turn/interrupt') {
        proc.reply(request, {})
        proc.wire(completed('failed', { message: 'session_turn_limit_exceeded' }))
      }
    },
  })
  const result = await rigged.run(initial())
  assert.equal(result.outcome, 'error')
  assert.equal(result.reason, 'approval_required')
})

test('rejects invalid options before spawning', async () => {
  for (const options of [
    { ...initial(), budget: { maxMessages: -1 } }, { ...initial(), budget: { maxMessages: 1.5 } },
    { ...initial(), route: { sandbox: 'auto-escalate' } }, { ...initial(), prompt: '' },
    { ...initial(), prompt: 'nul\u0000inside' },
    { ...initial(), title: 'line one\nline two' }, { ...initial(), title: '   ' },
  ]) {
    const rigged = rig()
    assert.equal((await rigged.run(options)).reason, 'invalid_options')
    assert.equal(rigged.calls.length, 0)
  }
})
