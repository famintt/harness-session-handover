import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

/** Bounds are local safety limits, not provider quotas. */
export const DEFAULT_LIMITS = Object.freeze({
  rpcTimeoutMs: 30_000,
  sessionTimeoutMs: 60 * 60_000,
  interruptTimeoutMs: 15_000,
  shutdownTimeoutMs: 3_000,
  killTimeoutMs: 3_000,
  maxLineBytes: 8 * 1024 * 1024,
  maxOutputBytes: 64 * 1024 * 1024,
  maxTranscriptBytes: 8 * 1024 * 1024,
  maxItems: 20_000,
  maxEvents: 200_000,
})

const TOOL_TYPES = new Set([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'collabToolCall', 'webSearch', 'imageView',
])
const APPROVALS = new Set(['never', 'on-request', 'on-failure', 'untrusted'])
const SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value) => typeof value === 'string' && value.length > 0 && !value.includes('\u0000')
const fault = (code, message) => Object.assign(new Error(message), { code })
const errorOf = (error, code = 'adapter_error') => ({
  code: typeof error?.code === 'string' || typeof error?.code === 'number' ? error.code : code,
  message: String(error?.message ?? error ?? code).slice(0, 4000),
})

function versionParts(value) {
  return value.split('.').map((part) => Number.parseInt(part, 10))
}

function newerVersion(left, right) {
  const a = versionParts(left)
  const b = versionParts(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function findOnPath(name, { platform, env, exists, extensions }) {
  const path = platform === 'win32' ? win32 : posix
  const names = extensions.map((extension) => `${name}${extension}`)
  for (const directory of String(env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue
    for (const candidate of names) {
      try {
        if (exists(path.join(directory, candidate))) return path.join(directory, candidate)
      } catch { /* unreadable PATH entry: keep looking */ }
    }
  }
  return null
}

/**
 * Locate a Codex CLI without installing or configuring anything.
 * Order: SESSION_HANDOFF_CODEX_EXE, PATH, then the Codex desktop (MSIX) bundle on Windows.
 * The desktop app ships the same CLI at
 * <Program Files>\WindowsApps\OpenAI.Codex_<version>_<arch>__<hash>\app\resources\codex.exe,
 * whose folder name changes on every update, so the highest installed version wins.
 */
export function findCodexExecutable(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const exists = options.existsSync ?? existsSync
  const readdir = options.readdirSync ?? readdirSync
  const override = env.SESSION_HANDOFF_CODEX_EXE
  if (text(override)) {
    try { if (exists(override)) return override } catch { /* fall through to discovery */ }
  }
  const onPath = findOnPath('codex', {
    platform, env, exists,
    extensions: platform === 'win32' ? ['.exe'] : [''],
  })
  if (onPath) return onPath
  if (platform !== 'win32') return null
  const roots = [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files'].filter(text)
  let best = null
  let bestVersion = null
  for (const root of new Set(roots)) {
    const windowsApps = win32.join(root, 'WindowsApps')
    let entries
    try { entries = readdir(windowsApps) } catch { continue }
    for (const entry of entries) {
      const match = /^OpenAI\.Codex_(\d+(?:\.\d+)*)_[^\\/]+$/i.exec(entry)
      if (!match) continue
      if (bestVersion && newerVersion(match[1], bestVersion) <= 0) continue
      const candidate = win32.join(windowsApps, entry, 'app', 'resources', 'codex.exe')
      try {
        if (!exists(candidate)) continue
      } catch { continue }
      best = candidate
      bestVersion = match[1]
    }
  }
  if (best) return best
  // A cmd/bat shim is returned only when nothing native exists, so the adapter can
  // refuse it with a specific message instead of failing with a bare spawn error.
  return findOnPath('codex', { platform, env, exists, extensions: ['.cmd', '.bat'] })
}

function normalize(options, resolveExecutable = () => null) {
  if (!object(options) || !text(options.cwd) || !text(options.prompt)) {
    throw fault('invalid_options', 'cwd and prompt must be non-empty strings without NUL bytes')
  }
  if (options.title !== undefined && (!text(options.title) || !options.title.trim() || options.title.length > 200 || /[\x00-\x1f\x7f]/.test(options.title))) {
    throw fault('invalid_options', 'title must contain 1–200 characters on one line')
  }
  const supplied = options.route ?? {}
  if (!object(supplied)) throw fault('invalid_options', 'route must be an object')
  const route = { approvalPolicy: 'never', sandbox: 'read-only' }
  for (const key of ['model', 'provider', 'effort', 'approvalPolicy', 'sandbox']) {
    if (supplied[key] !== undefined) {
      if (!text(supplied[key])) throw fault('invalid_options', `route.${key} must be a non-empty string`)
      route[key] = supplied[key]
    }
  }
  if (!APPROVALS.has(route.approvalPolicy) || !SANDBOXES.has(route.sandbox)) {
    throw fault('invalid_options', 'Unsupported approvalPolicy or sandbox; no fallback is applied')
  }
  if (options.onEvent !== undefined && typeof options.onEvent !== 'function') {
    throw fault('invalid_options', 'onEvent must be a synchronous function')
  }
  if (options.signal !== undefined && (typeof options.signal?.addEventListener !== 'function'
      || typeof options.signal?.removeEventListener !== 'function')) {
    throw fault('invalid_options', 'signal must be an AbortSignal')
  }
  if (options.budget !== undefined && !object(options.budget)) {
    throw fault('invalid_options', 'budget must be an object')
  }
  const maxMessages = options.budget?.maxMessages ?? 0
  if (!Number.isSafeInteger(maxMessages) || maxMessages < 0) {
    throw fault('invalid_options', 'budget.maxMessages must be a non-negative safe integer; 0 disables it')
  }
  const executable = options.executable ?? resolveExecutable() ?? 'codex'
  if (!text(executable) || executable.startsWith('-')) throw fault('invalid_options', 'Invalid executable')
  return { ...options, route, maxMessages, executable }
}

/** Only upstream error objects are inspected; transcript and stderr never trigger rotation. */
function sessionLimit(error) {
  const values = []
  function visit(value, depth = 0) {
    if (depth > 6 || values.length > 100) return
    if (typeof value === 'string' || typeof value === 'number') values.push(String(value))
    else if (object(value)) {
      for (const [key, entry] of Object.entries(value).slice(0, 50)) {
        values.push(key)
        visit(entry, depth + 1)
      }
    }
  }
  visit(error)
  // Authentication/account/rate failures must not become a session-rotation loop.
  const excluded = /^(?:401|403|429|unauthorized|authentication_failed|authenticationError|usageLimitExceeded|insufficient_quota|quota_exceeded|rate_limit_exceeded|rateLimitExceeded)$/i
  if (values.some((value) => excluded.test(value))) return false
  return values.some((value) => /(?:^|[^a-z0-9_])session_turn_limit_exceeded(?:$|[^a-z0-9_])/i.test(value))
}

function effectiveRoute(requested, reply) {
  const route = { ...requested }
  const provider = reply.modelProvider ?? reply.thread?.modelProvider
  for (const [key, value] of [
    ['model', reply.model], ['provider', provider],
    ['approvalPolicy', reply.approvalPolicy],
  ]) {
    if (text(value)) {
      if (has(requested, key) && requested[key] !== value) {
        throw fault('route_mismatch', `Codex returned a different ${key}; refusing to continue`)
      }
      route[key] = value
    }
  }
  // Explicit effort is applied by turn/start; thread/start may still report its default.
  if (!has(route, 'effort') && text(reply.reasoningEffort ?? reply.effort)) {
    route.effort = reply.reasoningEffort ?? reply.effort
  }
  const sandbox = typeof reply.sandbox === 'string' ? reply.sandbox : {
    readOnly: 'read-only', workspaceWrite: 'workspace-write', dangerFullAccess: 'danger-full-access',
  }[reply.sandbox?.type]
  if (reply.sandbox != null && sandbox === undefined) {
    throw fault('route_mismatch', 'Codex returned an unsupported sandbox policy; refusing to continue')
  }
  if (sandbox !== undefined && sandbox !== requested.sandbox) {
    throw fault('route_mismatch', 'Codex returned a different sandbox; refusing to continue')
  }
  return route
}

/** Kill only the owned child tree. No user process name or shell command is used. */
async function terminateNative(child, signal, platform, timeoutMs) {
  if (platform !== 'win32') {
    if (Number.isSafeInteger(child.pid) && child.pid > 0) {
      try { process.kill(-child.pid, signal); return } catch (error) {
        if (error.code === 'ESRCH') return
      }
    }
    child.kill(signal)
    return
  }
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) { child.kill(signal); return }
  await new Promise((resolve, reject) => {
    let helper
    let timer
    const finish = (error) => {
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    try {
      helper = nodeSpawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        shell: false, windowsHide: true, stdio: 'ignore',
      })
      helper.once('error', finish)
      helper.once('close', () => finish())
      timer = setTimeout(() => {
        helper.kill()
        finish(fault('cleanup_timeout', 'Windows process-tree cleanup did not finish'))
      }, timeoutMs)
    } catch (error) { finish(error) }
  })
}

/**
 * Test/embedding seam. spawn is Node's spawn signature; terminate(child, signal) is async.
 * limits only adjust local time/memory bounds. No model or filesystem mocks are required.
 */
export function createCodexAdapter(dependencies = {}) {
  const spawn = dependencies.spawn ?? nodeSpawn
  const platform = dependencies.platform ?? process.platform
  const limits = { ...DEFAULT_LIMITS, ...dependencies.limits }
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`Invalid ${key}`)
  }
  const terminate = dependencies.terminate ?? (dependencies.spawn
    ? async (child, signal) => { child.kill(signal) }
    : (child, signal) => terminateNative(child, signal, platform, limits.killTimeoutMs))
  const resolveExecutable = dependencies.resolveExecutable ?? (() => findCodexExecutable({ platform }))

  return { async runSession(rawOptions) {
    const counters = { modelRequests: null, assistantMessages: 0, toolCalls: 0 }
    const messages = []
    let sessionId = null
    let threadId = null
    let turnId = null
    let titleStatus
    let route = { approvalPolicy: 'never', sandbox: 'read-only' }
    let options
    let child
    let closed = false
    let exitCode
    let exitSignal
    let forced = false
    let outcome
    let stopIntent
    let turnComplete = false
    let startingTurn = false
    let nextId = 1
    let outputBytes = 0
    let transcriptBytes = 0
    let eventCount = 0
    let observerFailed = false
    let line = ''
    let turnError
    let sessionTimer
    let interruptTimer
    const decoder = new StringDecoder('utf8')
    const pending = new Map()
    const assistants = new Set()
    const tools = new Set()
    const itemIds = new Set()
    const completedTools = new Set()
    const timers = new Set()
    let finishOutcome
    let finishClose
    const finished = new Promise((resolve) => { finishOutcome = resolve })
    const childClosed = new Promise((resolve) => { finishClose = resolve })
    const timer = (fn, ms) => {
      const handle = setTimeout(() => { timers.delete(handle); fn() }, ms)
      timers.add(handle)
      return handle
    }
    const clear = (handle) => { clearTimeout(handle); timers.delete(handle) }
    const settle = (value) => {
      if (outcome) return
      outcome = value
      clear(sessionTimer)
      clear(interruptTimer)
      for (const entry of pending.values()) {
        clear(entry.timer)
        entry.reject(fault('session_finished', 'Session finished before the RPC response'))
      }
      pending.clear()
      finishOutcome(value)
    }
    const fail = (error, reason = error?.code ?? 'adapter_error') => {
      settle({ outcome: 'error', reason, error: errorOf(error) })
    }
    const emit = (event) => {
      if (!options?.onEvent || observerFailed || outcome) return
      try {
        const result = options.onEvent(event)
        if (result && typeof result.then === 'function') {
          // The public callback is sync; consume a rejected Promise to avoid a stray rejection.
          Promise.resolve(result).catch(() => {})
          throw fault('observer_error', 'onEvent must be synchronous')
        }
      } catch (error) {
        observerFailed = true
        fail(fault('observer_error', `onEvent failed: ${error?.message ?? error}`))
        throw fault('observer_error', 'Event observer failed')
      }
    }
    const send = (value) => {
      if (!child?.stdin?.writable || child.stdin.destroyed || closed) {
        throw fault('stdin_closed', 'Codex stdin is not writable')
      }
      const wire = `${JSON.stringify(value)}\n`
      child.stdin.write(wire, (error) => { if (error && !outcome) fail(error, 'stdin_error') })
    }
    const rpc = (method, params) => new Promise((resolve, reject) => {
      if (outcome) { reject(fault('session_finished', 'Session already finished')); return }
      const id = nextId++
      const deadline = timer(() => {
        pending.delete(id)
        const error = fault('rpc_timeout', `Codex ${method} did not respond before the deadline`)
        reject(error)
        fail(error)
      }, limits.rpcTimeoutMs)
      pending.set(id, { resolve, reject, timer: deadline, method })
      try { send({ id, method, params }) } catch (error) {
        clear(deadline)
        pending.delete(id)
        reject(error)
        fail(error)
      }
    })
    const stop = (kind, reason) => {
      if (outcome || stopIntent) return
      stopIntent = { outcome: kind, reason }
      if (turnComplete) { settle(stopIntent); return }
      if (!turnId) {
        if (!startingTurn) settle(stopIntent)
        return
      }
      interruptTimer = timer(() => {
        fail(fault('interrupt_timeout', 'Codex did not report turn/completed after turn/interrupt'))
      }, limits.interruptTimeoutMs)
      rpc('turn/interrupt', { threadId, turnId }).catch((error) => {
        if (!outcome) fail(error, 'interrupt_failed')
      })
    }
    const bindTurn = (id) => {
      if (!text(id)) throw fault('protocol_error', 'Missing turn id')
      if (turnId && turnId !== id) throw fault('protocol_error', 'Conflicting active turn ids')
      turnId = id
      // Cancellation can arrive while turn/start is in flight.
      if (stopIntent && !interruptTimer && !outcome) {
        const intent = stopIntent
        stopIntent = undefined
        stop(intent.outcome, intent.reason)
      }
    }
    const inTurn = (params, completed = false) => {
      if (!object(params) || params.threadId !== threadId || threadId === null) return false
      const id = completed ? params.turn?.id : params.turnId
      if (!text(id)) throw fault('protocol_error', 'Missing notification turn id')
      return id === turnId
    }
    const append = (role, content) => {
      if (typeof content !== 'string') throw fault('protocol_error', 'Message content must be text')
      const size = Buffer.byteLength(content, 'utf8')
      if (transcriptBytes + size > limits.maxTranscriptBytes) {
        throw fault('transcript_limit', 'Transcript exceeds the local byte bound')
      }
      transcriptBytes += size
      const message = { role, content }
      messages.push(message)
      emit({ kind: 'message', sessionId, message, counters: { ...counters } })
    }
    const itemEvent = (item, completed) => {
      if (!object(item) || !text(item.id) || !text(item.type)) throw fault('protocol_error', 'Malformed item')
      if (!itemIds.has(item.id)) {
        if (itemIds.size >= limits.maxItems) throw fault('item_limit', 'Too many transcript items')
        itemIds.add(item.id)
      }
      if (item.type === 'agentMessage' && completed && !assistants.has(item.id)) {
        if (typeof item.text !== 'string') throw fault('protocol_error', 'agentMessage.text is missing')
        assistants.add(item.id)
        counters.assistantMessages++
        append('assistant', item.text)
        if (options.maxMessages > 0 && counters.assistantMessages >= options.maxMessages && !turnComplete) {
          stop('handoff', 'max_messages')
        }
      } else if (TOOL_TYPES.has(item.type)) {
        if (!tools.has(item.id)) {
          tools.add(item.id)
          counters.toolCalls++
          emit({ kind: 'tool', sessionId, itemId: item.id, toolType: item.type, counters: { ...counters } })
        }
        if (completed && !completedTools.has(item.id)) {
          completedTools.add(item.id)
          append('tool', JSON.stringify(item))
        }
      }
    }
    const denyRequest = (message) => {
      const { id, method } = message
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        send({ id, result: { decision: 'decline' } })
      } else if (method === 'item/permissions/requestApproval') {
        send({ id, result: { permissions: {}, scope: 'turn' } })
      } else if (method === 'mcpServer/elicitation/request') {
        send({ id, result: { action: 'decline', content: null } })
      } else {
        send({ id, error: { code: -32601, message: 'This client has no interactive approval, input, or dynamic-tool handler' } })
      }
      emit({ kind: 'approval-denied', sessionId, method })
      stop('error', 'approval_required')
    }
    const received = (message) => {
      if (outcome) return
      if (!object(message)) throw fault('protocol_error', 'JSON-RPC message must be an object')
      if (++eventCount > limits.maxEvents) throw fault('event_limit', 'Too many protocol messages')
      if (has(message, 'id')) {
        if (typeof message.method === 'string') { denyRequest(message); return }
        const entry = pending.get(message.id)
        if (!entry) return // Delayed/duplicate response cannot resolve another request.
        pending.delete(message.id)
        clear(entry.timer)
        if (object(message.error)) {
          // Old servers may lack naming or require a rollout from a first turn.
          // Those explicit compatibility errors must not create another thread.
          if (entry.method === 'thread/name/set' && (message.error.code === -32601
              || (message.error.code === -32600 && /(?:unknown (?:variant|method).*thread\/name\/set|no rollout found for thread)/i.test(message.error.message ?? '')))) {
            entry.resolve({ unsupported: true })
            return
          }
          const err = fault('rpc_error', message.error.message ?? 'Codex rejected the request')
          entry.reject(err)
          if (sessionLimit(message.error) && stopIntent?.reason !== 'approval_required') {
            settle({ outcome: 'handoff', reason: 'session_turn_limit_exceeded' })
          } else if (stopIntent?.reason === 'approval_required') {
            fail(err, 'approval_required')
          } else fail(err, 'rpc_error')
        } else if (has(message, 'result')) entry.resolve(message.result)
        else {
          const error = fault('protocol_error', 'RPC response has neither result nor error')
          entry.reject(error)
          fail(error)
        }
        return
      }
      const { method, params } = message
      if (typeof method !== 'string') throw fault('protocol_error', 'JSON-RPC notification has no method')
      if (method === 'turn/started' && params?.threadId === threadId && startingTurn) bindTurn(params.turn?.id)
      else if ((method === 'item/started' || method === 'item/completed') && inTurn(params)) {
        itemEvent(params.item, method === 'item/completed')
      } else if (method === 'error' && params?.threadId === threadId && inTurn(params)) {
        if (params.willRetry === true) emit({ kind: 'warning', sessionId, error: errorOf(params.error, 'upstream_retry') })
        else turnError = params.error
      } else if (method === 'turn/completed' && inTurn(params, true)) {
        turnComplete = true
        clear(interruptTimer)
        if (Array.isArray(params.turn.items)) {
          for (const item of params.turn.items) itemEvent(item, true)
        }
        const failure = params.turn.error ?? turnError
        if (stopIntent?.reason === 'approval_required') {
          settle({ ...stopIntent, error: { code: 'approval_required', message: 'This client declined a request requiring approval or user input' } })
        } else if (params.turn.status === 'failed' || failure) {
          if (sessionLimit(failure)) settle({ outcome: 'handoff', reason: 'session_turn_limit_exceeded' })
          else fail(errorOf(failure ?? 'Codex turn failed', 'turn_failed'), 'turn_failed')
        } else if (params.turn.status === 'interrupted') {
          settle(stopIntent ?? { outcome: 'cancelled', reason: 'turn_interrupted' })
        } else if (params.turn.status === 'completed') {
          settle(stopIntent ?? { outcome: 'complete' })
        } else throw fault('protocol_error', 'Unknown completed turn status')
      }
    }
    const read = (chunk) => {
      if (outcome) return
      outputBytes += Buffer.byteLength(chunk)
      if (outputBytes > limits.maxOutputBytes) { fail(fault('output_limit', 'Codex output exceeds the local byte bound')); return }
      const content = line + (typeof chunk === 'string' ? chunk : decoder.write(chunk))
      let start = 0
      try {
        for (let index = content.indexOf('\n'); index !== -1; index = content.indexOf('\n', start)) {
          const record = content.slice(start, index).replace(/\r$/, '')
          if (Buffer.byteLength(record) > limits.maxLineBytes) throw fault('line_limit', 'Codex JSONL record is too large')
          if (record.trim() !== '') {
            let parsed
            try { parsed = JSON.parse(record) } catch { throw fault('protocol_error', 'Codex stdout is not valid JSONL') }
            received(parsed)
          }
          start = index + 1
          if (outcome) break
        }
        line = content.slice(start)
        if (!outcome && Buffer.byteLength(line) > limits.maxLineBytes) throw fault('line_limit', 'Codex JSONL record is too large')
      } catch (error) { fail(error) }
    }
    const onAbort = () => stop('cancelled', 'aborted')
    const deadline = (promise, ms) => Promise.race([
      promise.then(() => true), new Promise((resolve) => timer(() => resolve(false), ms)),
    ])
    const cleanup = async () => {
      if (!child) return
      try { child.stdin?.end() } catch { /* already closed */ }
      if (!closed && !await deadline(childClosed, limits.shutdownTimeoutMs)) {
        forced = true
        await terminate(child, 'SIGTERM')
        if (!closed && !await deadline(childClosed, limits.killTimeoutMs)) {
          await terminate(child, 'SIGKILL')
          if (!closed && !await deadline(childClosed, limits.killTimeoutMs)) {
            throw fault('cleanup_timeout', 'Codex child did not close after termination')
          }
        }
      }
      if (!forced && outcome?.outcome !== 'error' && outcome?.outcome !== 'cancelled'
          && exitCode !== undefined && exitCode !== null && exitCode !== 0) {
        throw fault('process_exit', `Codex exited with code ${exitCode}`)
      }
    }

    try {
      options = normalize(rawOptions, resolveExecutable)
      route = options.route
      if (Buffer.byteLength(options.prompt) > limits.maxTranscriptBytes) throw fault('transcript_limit', 'Prompt is too large')
      messages.push({ role: 'user', content: options.prompt })
      transcriptBytes = Buffer.byteLength(options.prompt)
      if (options.signal?.aborted) settle({ outcome: 'cancelled', reason: 'aborted' })
      if (!outcome && platform === 'win32' && /\.(?:cmd|bat|ps1)$/i.test(options.executable)) {
        throw fault('windows_shim_unsupported', 'Use the native Codex executable on Windows; .cmd/.bat/.ps1 shims are not run through a shell')
      }
      if (!outcome) {
        child = spawn(options.executable, ['app-server', '--listen', 'stdio://'], {
          cwd: options.cwd, shell: false, windowsHide: true,
          detached: platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
        })
        child.once('error', (error) => fail(error, 'spawn_error'))
        child.once('exit', (code, signal) => { exitCode = code; exitSignal = signal })
        child.once('close', (code, signal) => {
          closed = true
          exitCode = code
          exitSignal = signal
          if (!outcome) fail(fault('process_exit', `Codex closed before turn/completed (code ${code}, signal ${signal ?? 'none'})`))
          finishClose()
        })
        if (!child.stdin || !child.stdout || !child.stderr) throw fault('spawn_error', 'Codex child must expose piped stdio')
        child.stdin.on('error', (error) => { if (!outcome) fail(error, 'stdin_error') })
        child.stdout.on('error', (error) => { if (!outcome) fail(error, 'stdout_error') })
        child.stdout.on('data', read)
        child.stdout.once('end', () => {
          if (!outcome && line.trim() !== '') fail(fault('protocol_error', 'Truncated Codex JSONL record'))
        })
        // Drain stderr without storing credentials, diagnostics, or unbounded output in the transcript.
        child.stderr.on('data', (chunk) => {
          outputBytes += Buffer.byteLength(chunk)
          if (!outcome && outputBytes > limits.maxOutputBytes) fail(fault('output_limit', 'Codex output exceeds the local byte bound'))
        })
        child.stderr.on('error', (error) => { if (!outcome) fail(error, 'stderr_error') })
        options.signal?.addEventListener('abort', onAbort, { once: true })
        if (options.signal?.aborted) onAbort()
        sessionTimer = timer(() => stop('error', 'session_timeout'), limits.sessionTimeoutMs)
        if (!outcome) {
          await rpc('initialize', { clientInfo: { name: 'session_handoff', title: 'Harness session handover', version: '1.4.0' } })
          send({ method: 'initialized', params: {} })
          const reply = await rpc('thread/start', {
            cwd: options.cwd, approvalPolicy: route.approvalPolicy, sandbox: route.sandbox,
            ...(route.model ? { model: route.model } : {}),
            ...(route.provider ? { modelProvider: route.provider } : {}),
          })
          if (!object(reply) || !text(reply.thread?.id)) throw fault('protocol_error', 'thread/start returned no thread id')
          threadId = reply.thread.id
          sessionId = text(reply.thread.sessionId) ? reply.thread.sessionId : threadId
          const sourceSessionId = options.sourceSessionId ?? options.sessionId
          if (sessionId === sourceSessionId || threadId === sourceSessionId) {
            throw fault('protocol_error', 'thread/start reused the source session id')
          }
          route = effectiveRoute(route, reply)
          emit({ kind: 'session', sessionId, threadId, route: { ...route } })
          if (options.title) {
            const named = await rpc('thread/name/set', { threadId, name: options.title })
            titleStatus = named?.unsupported ? 'unsupported' : 'applied'
          }
          startingTurn = true
          const sandboxPolicy = route.sandbox === 'workspace-write'
            ? { type: 'workspaceWrite', writableRoots: [options.cwd], networkAccess: false }
            : { type: route.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'readOnly' }
          const started = await rpc('turn/start', {
            threadId, cwd: options.cwd, approvalPolicy: route.approvalPolicy, sandboxPolicy,
            input: [{ type: 'text', text: options.prompt }],
            ...(route.model ? { model: route.model } : {}),
            ...(route.effort ? { effort: route.effort } : {}),
          })
          bindTurn(started?.turn?.id)
          startingTurn = false
        }
        await finished
      }
    } catch (error) { if (!outcome) fail(error) }
    finally {
      options?.signal?.removeEventListener('abort', onAbort)
      try { await cleanup() } catch (error) {
        outcome = { outcome: 'error', reason: 'cleanup_failed', error: errorOf(error) }
      }
      for (const handle of timers) clearTimeout(handle)
      for (const entry of pending.values()) entry.reject(fault('session_finished', 'Session closed'))
      pending.clear()
    }
    return {
      sessionId, ...outcome, messages, counters, route: { ...route },
      ...(titleStatus ? { titleStatus } : {}),
      ...(outcome?.outcome === 'error' && !outcome.error ? {
        error: { code: outcome.reason ?? 'adapter_error', message: `Codex run stopped: ${outcome.reason ?? 'unknown'}` },
      } : {}),
    }
  } }
}

const adapter = createCodexAdapter()
export async function runSession(options) {
  return adapter.runSession(options)
}
