import { spawn as spawnProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { TextDecoder } from 'node:util'
import { supportsSessionName } from '../../shared/claude-options.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ROUTE_KEYS = new Set(['model', 'effort', 'permissionMode'])
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const MODES = new Set(['default', 'manual', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'])
const SESSION_LIMIT = /(?:^|[^a-zA-Z0-9_])session_turn_limit_exceeded(?:$|[^a-zA-Z0-9_])/
const ACCOUNT_ERROR = /(?:rate[_ -]?limit|quota|authenticat|invalid[_ -]?api[_ -]?key|billing|account[_ -]?(?:hold|suspend))/i

/** Resource bounds, not model-request or billing budgets. */
export const DEFAULT_LIMITS = Object.freeze({
  timeoutMs: 30 * 60 * 1000,
  killGraceMs: 1500,
  cleanupTimeoutMs: 5000,
  maxPromptBytes: 1024 * 1024,
  maxOutputBytes: 32 * 1024 * 1024,
  maxLineBytes: 2 * 1024 * 1024,
  maxStderrBytes: 64 * 1024,
  maxMessages: 10000,
  maxEvents: 100000,
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const errorText = (error) => error instanceof Error ? error.message : String(error)
const failure = (code, message) => Object.assign(new Error(message), { code })

function normalizeLimits(overrides) {
  const limits = { ...DEFAULT_LIMITS }
  if (overrides === undefined) return limits
  if (!isObject(overrides)) throw new TypeError('limits must be an object')
  for (const [key, value] of Object.entries(overrides)) {
    if (!(key in DEFAULT_LIMITS) || !Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`Invalid Claude adapter limit: ${key}`)
    }
    limits[key] = value
  }
  return limits
}

function normalizeOptions(options, limits, platform) {
  if (!isObject(options)) throw failure('invalid_options', 'options must be an object')
  if (typeof options.cwd !== 'string' || options.cwd.length === 0 || /[\x00\r\n]/.test(options.cwd)) {
    throw failure('invalid_cwd', 'cwd must be a non-empty directory path')
  }
  if (typeof options.prompt !== 'string' || options.prompt.trim() === '' || options.prompt.includes('\0')) {
    throw failure('invalid_prompt', 'prompt must be non-empty text without NUL characters')
  }
  if (Buffer.byteLength(options.prompt) > limits.maxPromptBytes) throw failure('prompt_limit', 'prompt exceeds maxPromptBytes')
  const sessionId = options.sessionId ?? randomUUID()
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) throw failure('invalid_session_id', 'sessionId must be a UUID for a NEW session')
  if (options.sourceSessionId !== undefined) {
    if (typeof options.sourceSessionId !== 'string' || options.sourceSessionId === '' || options.sourceSessionId.length > 4096 || /[\x00\r\n]/.test(options.sourceSessionId)) {
      throw failure('invalid_source_session_id', 'sourceSessionId must be a non-empty source identifier')
    }
    if (options.sourceSessionId.toLowerCase() === sessionId.toLowerCase()) throw failure('source_session_reuse', 'The target sessionId must differ from sourceSessionId')
  }
  const route = options.route ?? {}
  if (!isObject(route)) throw failure('invalid_route', 'route must be an object')
  for (const key of Object.keys(route)) {
    if (!ROUTE_KEYS.has(key)) throw failure('unsupported_route', `Unsupported Claude route field: ${key}`)
  }
  const normalizedRoute = { permissionMode: 'dontAsk' }
  if (route.model !== undefined) {
    if (typeof route.model !== 'string' || route.model.length > 1024 || !/^[^\s\x00-\x1f\x7f-][^\s\x00-\x1f\x7f]*$/.test(route.model)) {
      throw failure('invalid_route', 'route.model must be a model identifier, not command-line arguments')
    }
    normalizedRoute.model = route.model
  }
  if (route.effort !== undefined) {
    if (!EFFORTS.has(route.effort)) throw failure('invalid_route', 'Unsupported Claude effort level')
    normalizedRoute.effort = route.effort
  }
  if (route.permissionMode !== undefined) {
    if (!MODES.has(route.permissionMode)) throw failure('invalid_route', 'Unsupported Claude permission mode')
    if (route.permissionMode === 'bypassPermissions') throw failure('permission_escalation', 'bypassPermissions is not allowed by the Claude handoff adapter')
    normalizedRoute.permissionMode = route.permissionMode
  }
  const budget = options.budget ?? {}
  if (!isObject(budget)) throw failure('invalid_budget', 'budget must be an object')
  for (const key of Object.keys(budget)) {
    if (key !== 'maxTurns') throw failure('unsupported_budget', `Unsupported Claude budget field: ${key}`)
  }
  if (budget.maxTurns !== undefined && (!Number.isSafeInteger(budget.maxTurns) || budget.maxTurns < 1)) {
    throw failure('invalid_budget', 'budget.maxTurns must be a positive safe integer')
  }
  const executable = options.executable ?? 'claude'
  if (typeof executable !== 'string' || executable === '' || /[\x00\r\n]/.test(executable)) {
    throw failure('invalid_executable', 'executable must name a program, without embedded arguments')
  }
  if (platform === 'win32' && /\.(?:cmd|bat|ps1)$/i.test(executable)) {
    throw failure('windows_shim_unsupported', 'Windows CLI shims are not executed through a shell. Use the native claude.exe, or run this adapter inside WSL with the Linux Claude binary.')
  }
  if (options.onEvent !== undefined && typeof options.onEvent !== 'function') throw failure('invalid_callback', 'onEvent must be a synchronous function')
  if (options.signal !== undefined && (typeof options.signal?.addEventListener !== 'function' || typeof options.signal?.removeEventListener !== 'function' || typeof options.signal?.aborted !== 'boolean')) {
    throw failure('invalid_signal', 'signal must be an AbortSignal')
  }
  const args = ['--print', '--output-format', 'stream-json', '--verbose', '--input-format', 'text', '--permission-prompts', 'none', '--session-id', sessionId]
  if (normalizedRoute.model !== undefined) args.push('--model', normalizedRoute.model)
  if (normalizedRoute.effort !== undefined) args.push('--effort', normalizedRoute.effort)
  args.push('--permission-mode', normalizedRoute.permissionMode)
  if (budget.maxTurns !== undefined) args.push('--max-turns', String(budget.maxTurns))
  return { ...options, sessionId, route: normalizedRoute, executable, args }
}

/** Only failure fields enter the classifier; ordinary assistant text never does. */
function classifyError(value) {
  const strings = []
  const visit = (entry, depth = 0) => {
    if (depth > 5 || strings.length >= 100) return
    if (typeof entry === 'string') strings.push(entry)
    else if (Array.isArray(entry)) for (const item of entry.slice(0, 100)) visit(item, depth + 1)
    else if (isObject(entry)) for (const key of ['code', 'type', 'subtype', 'error', 'errors', 'message']) visit(entry[key], depth + 1)
  }
  visit(value)
  const text = strings.join('\n')
  if (ACCOUNT_ERROR.test(text)) return 'error'
  return strings.some((item) => item === 'error_max_turns' || SESSION_LIMIT.test(item)) ? 'handoff' : 'error'
}

function createProtocol(options, limits, emit) {
  const state = {
    sessionId: options.sessionId,
    route: { ...options.route },
    messages: [{ role: 'user', content: options.prompt }],
    counters: { modelRequests: null, assistantMessages: 0, toolCalls: 0 },
    terminal: null,
    observedError: null,
  }
  const messageIds = new Set()
  const blockIds = new Set()
  const toolIds = new Set()
  let events = 0
  let assistantTextBlocks = 0
  const addMessage = (role, content) => {
    if (!content) return
    if (state.messages.length >= limits.maxMessages) throw failure('message_limit', 'Claude output exceeds maxMessages')
    const message = { role, content }
    state.messages.push(message)
    emit({ kind: 'message', sessionId: state.sessionId, ...message })
  }
  const reportError = (value, fallback) => {
    const message = typeof value === 'string' ? value : JSON.stringify(value ?? fallback)
    state.observedError = { outcome: classifyError(value), message: message.slice(0, limits.maxStderrBytes) }
    emit({ kind: 'error', sessionId: state.sessionId, error: value ?? fallback })
  }
  const consume = (event) => {
    if (!isObject(event) || typeof event.type !== 'string') throw failure('malformed_output', 'Each Claude stream record must be an object with a type')
    if (++events > limits.maxEvents) throw failure('event_limit', 'Claude output exceeds maxEvents')
    if (event.session_id !== undefined && (typeof event.session_id !== 'string' || event.session_id.toLowerCase() !== state.sessionId.toLowerCase())) {
      throw failure('session_mismatch', 'Claude emitted a different session_id; the adapter will not resume or switch sessions')
    }
    if (event.type === 'system' && event.subtype === 'init') {
      if (typeof event.model === 'string') state.route.model = event.model
      if (typeof event.effort === 'string') state.route.effort = event.effort
      if (typeof event.permissionMode === 'string') {
        const wanted = options.route.permissionMode === 'manual' ? 'default' : options.route.permissionMode
        state.route.permissionMode = event.permissionMode
        if (event.permissionMode !== wanted) throw failure('route_mismatch', 'Claude did not start in the requested permission mode')
      }
      emit({ kind: 'session', sessionId: state.sessionId, route: { ...state.route } })
    } else if (event.type === 'assistant') {
      if (!isObject(event.message) || !Array.isArray(event.message.content)) throw failure('malformed_output', 'Claude assistant record has no content array')
      const id = event.message.id ?? event.uuid ?? `event-${events}`
      if (!messageIds.has(id)) {
        messageIds.add(id)
        state.counters.assistantMessages += 1
      }
      for (const [index, block] of event.message.content.entries()) {
        if (!isObject(block)) throw failure('malformed_output', 'Claude assistant content block must be an object')
        const key = `${id}:${event.uuid ?? ''}:${index}:${JSON.stringify(block)}`
        if (blockIds.has(key)) continue
        blockIds.add(key)
        if (block.type === 'text') {
          if (typeof block.text !== 'string') throw failure('malformed_output', 'Claude text block is not a string')
          if (block.text) assistantTextBlocks += 1
          addMessage('assistant', block.text)
        } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
          if (typeof block.name !== 'string' || typeof block.id !== 'string') throw failure('malformed_output', 'Claude tool_use block needs a name and id')
          if (toolIds.has(block.id)) continue
          toolIds.add(block.id)
          state.counters.toolCalls += 1
          emit({ kind: 'tool', sessionId: state.sessionId, id: block.id, name: block.name, input: block.input })
        }
      }
      if (event.message.usage !== undefined) emit({ kind: 'usage', sessionId: state.sessionId, usage: event.message.usage })
      if (event.error !== undefined) reportError(event.error, 'Claude assistant error')
      if (event.aborted === true) reportError('Claude marked an assistant message aborted', 'aborted')
    } else if (event.type === 'user' && isObject(event.message) && Array.isArray(event.message.content)) {
      for (const block of event.message.content) {
        if (block?.type === 'tool_result') {
          const text = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '')
          addMessage('tool', text)
        }
      }
    } else if (event.type === 'error') {
      reportError(event.error ?? event, 'Claude stream error')
    } else if (event.type === 'result') {
      if (state.terminal !== null) throw failure('multiple_results', 'Claude produced multiple terminal results for one prompt')
      if (typeof event.subtype !== 'string') throw failure('malformed_output', 'Claude result has no subtype')
      if (event.usage !== undefined) emit({ kind: 'usage', sessionId: state.sessionId, usage: event.usage, nativeTurns: event.num_turns ?? null })
      if (event.subtype === 'success' && event.is_error !== true) {
        if (typeof event.result === 'string' && assistantTextBlocks === 0) addMessage('assistant', event.result)
        state.terminal = { outcome: 'complete' }
      } else {
        const error = { subtype: event.subtype, errors: event.errors, error: event.error, message: event.result }
        reportError(error, event.subtype)
        state.terminal = { outcome: classifyError(error), reason: event.subtype, error: state.observedError.message }
      }
    }
  }
  return { state, consume }
}

/** Terminate the owned process group; Windows uses the native taskkill tree operation. */
async function terminateTree(child, signal, platform) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) { child.kill(signal); return }
  if (platform !== 'win32') {
    try { process.kill(-child.pid, signal); return } catch { child.kill(signal); return }
  }
  await new Promise((resolve) => {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    let killer
    let settled = false
    let timer
    const finish = () => { if (settled) return; settled = true; clearTimeout(timer); resolve() }
    try {
      killer = spawnProcess(taskkill, ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })
      killer.once('error', () => { child.kill(signal); finish() })
      killer.once('close', (code) => { if (code !== 0) child.kill(signal); finish() })
      timer = setTimeout(() => { killer.kill(); child.kill(signal); finish() }, 1000)
    } catch { child.kill(signal); finish() }
  })
}

/**
 * Create an isolated runner. Dependency/limit injection is for deterministic tests;
 * the exported runSession below uses the real native spawn and documented bounds.
 */
export function createSessionRunner({ spawn = spawnProcess, platform = process.platform, limits: overrides, terminate = terminateTree, supportsName = supportsSessionName } = {}) {
  const limits = normalizeLimits(overrides)
  return async function run(options) {
    let config
    try { config = normalizeOptions(options, limits, platform) } catch (error) {
      return { sessionId: typeof options?.sessionId === 'string' ? options.sessionId : null, outcome: 'error', reason: error.code ?? 'invalid_options', messages: [], counters: { modelRequests: null, assistantMessages: 0, toolCalls: 0 }, route: {}, error: errorText(error) }
    }
    const base = { sessionId: config.sessionId, outcome: 'cancelled', reason: 'aborted', messages: [{ role: 'user', content: config.prompt }], counters: { modelRequests: null, assistantMessages: 0, toolCalls: 0 }, route: { ...config.route } }
    if (config.signal?.aborted) return base
    return await new Promise((resolve) => {
      let child
      let settled = false
      let stopped = null
      let timeout
      let escalation
      let cleanupDeadline
      let exitDrainDeadline
      let stdoutBytes = 0
      let stderrBytes = 0
      let pending = ''
      let stderr = ''
      let stderrTail = Buffer.alloc(0)
      const decoder = new TextDecoder('utf-8', { fatal: true })
      const killTasks = []
      const handlers = []
      const listen = (emitter, event, handler) => { emitter.on(event, handler); handlers.push(() => emitter.off(event, handler)) }
      const emit = (event) => {
        if (settled || stopped || !config.onEvent) return
        try {
          const returned = config.onEvent(event)
          if (returned && typeof returned.then === 'function') {
            Promise.resolve(returned).catch(() => {})
            throw new TypeError('onEvent must be synchronous')
          }
        } catch (error) { throw failure('callback_failed', `onEvent failed: ${errorText(error)}`) }
      }
      const protocol = createProtocol(config, limits, emit)
      const result = (outcome) => ({ sessionId: protocol.state.sessionId, ...outcome, messages: protocol.state.messages, counters: { ...protocol.state.counters }, route: { ...protocol.state.route } })
      const finish = async (outcome) => {
        if (settled) return
        settled = true
        for (const timer of [timeout, escalation, cleanupDeadline, exitDrainDeadline]) clearTimeout(timer)
        config.signal?.removeEventListener('abort', onAbort)
        for (const remove of handlers) remove()
        await Promise.allSettled(killTasks)
        resolve(result(outcome))
      }
      const kill = (signal) => {
        const task = Promise.resolve().then(() => terminate(child, signal, platform))
        killTasks.push(task)
        // Observe immediately; finish still waits for every cleanup attempt.
        task.catch(() => {})
      }
      const stop = (outcome) => {
        if (settled || stopped) return
        stopped = outcome
        if (!child) { void finish(outcome); return }
        child.stdin?.destroy()
        kill('SIGTERM')
        if (settled) return
        escalation = setTimeout(() => { if (!settled) kill('SIGKILL') }, limits.killGraceMs)
        cleanupDeadline = setTimeout(() => {
          if (!settled) {
            child.stdout?.destroy()
            child.stderr?.destroy()
            void finish({ outcome: 'error', reason: 'cleanup_timeout', error: `Could not confirm Claude process exit after ${outcome.reason}; do not rotate while its work may still run` })
          }
        }, limits.cleanupTimeoutMs)
      }
      const fail = (error) => stop({ outcome: 'error', reason: error.code ?? 'process_error', error: errorText(error) })
      const onAbort = () => stop({ outcome: 'cancelled', reason: 'aborted' })
      const parseLine = (line) => {
        if (line.trim() === '' || stopped || settled) return
        if (Buffer.byteLength(line) > limits.maxLineBytes) throw failure('line_limit', 'Claude output record exceeds maxLineBytes')
        let event
        try { event = JSON.parse(line) } catch { throw failure('malformed_output', 'Claude stdout contains malformed JSON') }
        protocol.consume(event)
      }
      const data = (chunk) => {
        if (stopped || settled) return
        try {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          stdoutBytes += bytes.length
          if (stdoutBytes > limits.maxOutputBytes) throw failure('output_limit', 'Claude output exceeds maxOutputBytes')
          pending += decoder.decode(bytes, { stream: true })
          let newline
          while (!stopped && !settled && (newline = pending.indexOf('\n')) !== -1) {
            const line = pending.slice(0, newline)
            pending = pending.slice(newline + 1)
            parseLine(line)
          }
          if (Buffer.byteLength(pending) > limits.maxLineBytes) throw failure('line_limit', 'Claude output record exceeds maxLineBytes')
        } catch (error) {
          const normalized = error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
            ? failure('malformed_output', 'Claude stdout is not valid UTF-8')
            : error.code ? error : failure('malformed_output', errorText(error))
          fail(normalized)
        }
      }
      try {
        emit({ kind: 'session', sessionId: config.sessionId, cwd: config.cwd, route: { ...config.route }, status: 'starting' })
        if (config.signal?.aborted) { void finish({ outcome: 'cancelled', reason: 'aborted' }); return }
        const title = config.prompt.split(/\r?\n/, 1)[0]
        if (/^handoff-[a-z0-9]{1,12}$/i.test(title) && supportsName(config.executable)) config.args.push('--name', title)
        child = spawn(config.executable, config.args, { cwd: config.cwd, shell: false, windowsHide: true, detached: platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
        if (!child?.stdout || !child?.stderr || !child?.stdin) throw failure('invalid_process', 'Claude process must provide piped stdin, stdout, and stderr')
      } catch (error) {
        if (child) fail(error)
        else void finish({ outcome: 'error', reason: error.code === 'callback_failed' ? 'callback_failed' : 'spawn_error', error: errorText(error) })
        return
      }
      listen(child, 'error', (error) => {
        const hint = platform === 'win32' && (error.code === 'ENOENT' || error.code === 'EINVAL') ? ' Use native claude.exe; .cmd/.bat shims require a shell and are not supported.' : ''
        fail(failure('spawn_error', `Could not run Claude: ${errorText(error)}${hint}`))
      })
      listen(child.stdout, 'data', data)
      listen(child.stdout, 'error', (error) => fail(failure('stdout_error', errorText(error))))
      listen(child.stderr, 'data', (chunk) => {
        if (settled || stopped) return
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        stderrBytes += bytes.length
        stderrTail = Buffer.concat([stderrTail, bytes]).subarray(-limits.maxStderrBytes)
        stderr = stderrTail.toString('utf8')
        if (stderrBytes > limits.maxOutputBytes) fail(failure('output_limit', 'Claude stderr exceeds maxOutputBytes'))
      })
      listen(child.stderr, 'error', (error) => fail(failure('stderr_error', errorText(error))))
      listen(child.stdin, 'error', (error) => fail(failure('stdin_error', `Could not deliver Claude prompt: ${errorText(error)}`)))
      listen(child, 'exit', () => {
        if (!settled && !stopped) exitDrainDeadline = setTimeout(() => fail(failure('pipe_timeout', 'Claude exited but its output pipes did not close')), limits.cleanupTimeoutMs)
      })
      listen(child, 'close', (code, signal) => {
        if (settled) return
        if (stopped) { void finish(stopped); return }
        try { pending += decoder.decode(); parseLine(pending) } catch (error) {
          const normalized = error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
            ? failure('malformed_output', 'Claude stdout ended with invalid UTF-8')
            : error.code ? error : failure('malformed_output', errorText(error))
          void finish({ outcome: 'error', reason: normalized.code, error: errorText(normalized) }); return
        }
        if (signal) { void finish({ outcome: 'error', reason: 'process_signal', error: `Claude exited after ${signal}` }); return }
        if (code !== 0 && ACCOUNT_ERROR.test(stderr)) {
          void finish({ outcome: 'error', reason: 'process_exit', error: stderr }); return
        }
        const terminal = protocol.state.terminal
        if (terminal?.outcome === 'handoff') { void finish(terminal); return }
        if (terminal?.outcome === 'error') { void finish(terminal); return }
        if (code !== 0) {
          const observed = protocol.state.observedError
          const outcome = observed?.outcome ?? classifyError(stderr)
          void finish({ outcome, reason: outcome === 'handoff' ? 'session_turn_limit_exceeded' : 'process_exit', error: observed?.message || stderr || `Claude exited with code ${String(code)}` }); return
        }
        if (terminal === null) {
          const observed = protocol.state.observedError
          void finish(observed
            ? { outcome: observed.outcome, reason: observed.outcome === 'handoff' ? 'session_turn_limit_exceeded' : 'claude_error', error: observed.message }
            : { outcome: 'error', reason: 'missing_result', error: stderr || 'Claude exited without a terminal result record' })
          return
        }
        // A recovered transient assistant error is not allowed to turn a final native success into a rotation.
        void finish(terminal)
      })
      config.signal?.addEventListener('abort', onAbort, { once: true })
      timeout = setTimeout(() => stop({ outcome: 'error', reason: 'timeout', error: `Claude exceeded the ${limits.timeoutMs}ms execution deadline` }), limits.timeoutMs)
      if (config.signal?.aborted) { onAbort(); return }
      try { child.stdin.end(config.prompt) }
      catch (error) { fail(error.code ? error : failure('stdin_error', errorText(error))) }
    })
  }
}

/**
 * Start one NEW Claude Code print-mode session. This adapter does not rotate,
 * resume, install plugins, write user configuration, or estimate hidden requests.
 * @param {{cwd:string,prompt:string,sessionId?:string,sourceSessionId?:string,route?:{model?:string,effort?:string,permissionMode?:string},budget?:{maxTurns?:number},executable?:string,signal?:AbortSignal,onEvent?:(event:object)=>void}} options
 */
export async function runSession(options) {
  return await createSessionRunner()(options)
}
