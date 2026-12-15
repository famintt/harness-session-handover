#!/usr/bin/env node
/** One CLI for two portable adapters. No changes to personal CLI configuration. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { buildSummary } from '../shared/core.mjs'
import { FileStore, prepareHandoff, requirePlatform } from '../shared/store.mjs'
import { runChain } from '../shared/controller.mjs'

export const HELP = `Harness session handover — shared core, DSH / Codex / Claude Code adapters

Use $handoff to list old chats and continue the selected history in the current chat.
Explicitly say "换个新聊天继续" to save the current work and create another native chat.
The commands below launch controlled CLI sessions; they do not switch the desktop chat.

node bin/handoff.mjs prepare --platform codex|claude-code --source-session ID --summary-file FILE [route options]
node bin/handoff.mjs status [--record ID] [--state-dir DIR]
node bin/handoff.mjs start --record ID [--auto] [--max-handoffs 3]
node bin/handoff.mjs run --platform codex|claude-code --prompt-file FILE [--auto] [budget and route options]

Common: --cwd DIR (defaults to current directory), --state-dir DIR, --executable PATH
Codex executable: --executable, else SESSION_HANDOFF_CODEX_EXE, else codex on PATH,
else the CLI bundled with the Codex desktop app on Windows (highest installed version).
Codex route: --model MODEL --provider NAME --effort LEVEL --approval-policy POLICY --sandbox MODE
Claude route: --model MODEL --effort LEVEL --permission-mode MODE
Budgets: --max-messages N (Codex completed assistant messages); --max-turns N (Claude native turns).
No budget or automatic rotation by default. Neither budget claims exact provider request counts.
--prompt-file - reads a prompt from stdin. --summary-file - reads a prepared summary from stdin.
The native SessionStart hook prints the current session ID and a prepare command; it never launches a session.
State defaults to ~/.session-handoff. start uses the saved working directory/model/policy unchanged.
An interrupted launch with unknown outcome requires inspection, and is never silently duplicated.
`

const VALUE_FLAGS = new Set(['platform', 'source-session', 'summary-file', 'prompt-file', 'cwd', 'state-dir', 'record', 'model', 'provider', 'effort', 'approval-policy', 'sandbox', 'permission-mode', 'max-messages', 'max-turns', 'max-handoffs', 'executable'])
export function parseArgs(args) {
  const [command = 'help', ...tail] = args
  if (command === '--help' || command === '-h') return { command: 'help', options: {} }
  if (!['help', 'prepare', 'status', 'start', 'run', 'hook'].includes(command)) throw new Error(`unknown command ${command}`)
  const options = {}
  for (let index = 0; index < tail.length; index += 1) {
    const token = tail[index]
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${token}`)
    const name = token.slice(2)
    if (Object.hasOwn(options, name)) throw new Error(`duplicate option --${name}`)
    if (name === 'auto') { options.auto = true; continue }
    if (!VALUE_FLAGS.has(name)) throw new Error(`unknown option ${token}`)
    const value = tail[++index]
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`)
    options[name] = value
  }
  const allowedByCommand = {
    help: [], hook: ['platform'], status: ['record', 'state-dir'],
    prepare: ['platform', 'source-session', 'summary-file', 'cwd', 'state-dir', 'model', 'provider', 'effort', 'approval-policy', 'sandbox', 'permission-mode', 'max-messages', 'max-turns'],
    start: ['record', 'state-dir', 'executable', 'auto', 'max-handoffs'],
    run: ['platform', 'prompt-file', 'cwd', 'state-dir', 'executable', 'model', 'provider', 'effort', 'approval-policy', 'sandbox', 'permission-mode', 'max-messages', 'max-turns', 'auto', 'max-handoffs'],
  }
  for (const name of Object.keys(options)) if (!allowedByCommand[command].includes(name)) throw new Error(`--${name} does not apply to ${command}`)
  return { command, options }
}
function integer(value, name, { zero = false, fallback } = {}) {
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < (zero ? 0 : 1)) throw new Error(`${name} must be a ${zero ? 'nonnegative' : 'positive'} integer`)
  return Number(value)
}
export function routeAndBudget(platform, options) {
  requirePlatform(platform)
  const route = {}
  for (const key of ['model', 'effort']) if (options[key]) route[key] = options[key]
  const budget = {}
  if (platform === 'codex') {
    if (options['permission-mode'] || options['max-turns']) throw new Error('Codex uses --approval-policy, --sandbox and --max-messages')
    for (const [arg, key] of [['provider', 'provider'], ['approval-policy', 'approvalPolicy'], ['sandbox', 'sandbox']]) if (options[arg]) route[key] = options[arg]
    if (options['max-messages']) budget.maxMessages = integer(options['max-messages'], '--max-messages')
  } else {
    if (options.provider || options['approval-policy'] || options.sandbox || options['max-messages']) throw new Error('Claude Code uses --permission-mode and --max-turns; provider selection stays in Claude configuration')
    if (options['permission-mode']) route.permissionMode = options['permission-mode']
    if (options['max-turns']) budget.maxTurns = integer(options['max-turns'], '--max-turns')
  }
  return { route, budget }
}
async function inputText(file, limit) {
  if (!file) throw new Error('an input file is required; use - for stdin')
  let chunks = []
  let total = 0
  const stream = file === '-' ? process.stdin : fs.createReadStream(file)
  for await (const chunk of stream) {
    total += Buffer.byteLength(chunk)
    if (total > limit) { if (file !== '-') stream.destroy(); throw new Error(`input exceeds ${limit} bytes`) }
    chunks.push(Buffer.from(chunk))
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) throw new Error('input must not be empty')
  return text
}
async function loadAdapter(platform) {
  return platform === 'codex' ? (await import('../adapters/codex/adapter.mjs')).runSession : (await import('../adapters/claude-code/adapter.mjs')).runSession
}
export function nativeHookContext(platform, input) {
  requirePlatform(platform)
  if (typeof input.session_id !== 'string' || !input.session_id) throw new Error('SessionStart input has no session_id')
  const cli = fileURLToPath(import.meta.url).replace(/\\/g, '/')
  const prepare = ['node', cli, 'prepare', '--platform', platform, '--source-session', input.session_id, '--cwd', input.cwd || process.cwd(), '--summary-file', 'PATH_TO_SUMMARY']
  if (typeof input.model === 'string' && input.model) prepare.push('--model', input.model)
  if (platform === 'claude-code' && typeof input.permission_mode === 'string') prepare.push('--permission-mode', input.permission_mode)
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: [
    `[session-handoff] Current ${platform} source session ID: ${input.session_id}.`,
    ...(platform === 'codex' ? ['For $handoff, use the installed current-chat-picker.mjs capture or list and show only its filtered text. Continue the selected history in this current chat. Native create_thread/navigation or the CLI start command applies only when the user explicitly requests another new chat.'] : []),
    `To prepare a handoff, first write a complete summary (goal, decisions/reasons, file paths, evidence, unresolved work, next step), then run this command with a real summary path:`,
    'Prepare argument vector (JSON data, not a shell command; pass arguments directly or quote them for the active shell):',
    JSON.stringify(prepare),
    'The prepare command saves a document and record only. Start that record explicitly to launch a fresh controlled session. Keep the current session intact.',
    platform === 'codex' ? 'Codex hook input may omit provider/effort/approval/sandbox. Supply the original values explicitly when preparing if needed; this plugin cannot infer them.' : 'Supply the original effort when preparing if needed; a missing setting is not evidence of its value.',
    'Automatic continuation is available through the standalone run/start controller with --auto; loading this hook does not enable it.',
  ].join('\n') } }
}

export function progressText(event) {
  if (event?.kind === 'message') {
    const message = event.message ?? event
    return message.role === 'assistant' ? String(message.content ?? message.text ?? '') + '\n' : ''
  }
  if (event?.kind === 'session') return `[handoff] ${event.status === 'starting' ? 'reserved' : 'session'} ${event.sessionId}\n`
  if (event?.kind === 'handoff') return `[handoff] rotation ${event.rotation}, record ${event.recordId}\n`
  return ''
}

export async function main(args = process.argv.slice(2)) {
  const { command, options } = parseArgs(args)
  if (command === 'help') { process.stdout.write(HELP); return }
  if (command === 'hook') {
    const text = await inputText('-', 128 * 1024)
    process.stdout.write(JSON.stringify(nativeHookContext(options.platform, JSON.parse(text))) + '\n')
    return
  }
  const store = new FileStore(options['state-dir'])
  if (command === 'status') {
    const value = options.record ? store.read(options.record) : store.list()
    process.stdout.write(JSON.stringify(value, null, 2) + '\n'); return
  }
  if (command === 'prepare') {
    const platform = requirePlatform(options.platform)
    const { route, budget } = routeAndBudget(platform, options)
    const summary = await inputText(options['summary-file'], 100 * 1024)
    const record = await prepareHandoff(store, { platform, sourceSessionId: options['source-session'], cwd: path.resolve(options.cwd ?? process.cwd()), route, budget, summary, goal: '' })
    process.stdout.write(JSON.stringify(record, null, 2) + '\n'); return
  }
  let initialRecord
  let initialPrompt
  if (command === 'run') {
    const platform = requirePlatform(options.platform)
    const { route, budget } = routeAndBudget(platform, options)
    initialPrompt = await inputText(options['prompt-file'], 100 * 1024)
    const cwd = path.resolve(options.cwd ?? process.cwd())
    initialRecord = await prepareHandoff(store, {
      platform, sourceSessionId: `launch-${randomUUID()}`, cwd, route, budget, goal: initialPrompt,
      summary: buildSummary({ sessionId: '(new run)', platform, cwd, local: true, goal: initialPrompt, lines: ['Initial run, no prior work.'] }),
    })
  } else {
    if (!options.record) throw new Error('start requires --record ID')
    initialRecord = store.read(options.record)
    if (!initialRecord) throw new Error('handoff record not found')
  }
  const adapter = await loadAdapter(initialRecord.platform)
  const abort = new AbortController()
  const cancel = () => abort.abort()
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel)
  let result
  try {
    result = await runChain({ store, adapter, initialRecord, initialPrompt, auto: options.auto === true,
      maxHandoffs: integer(options['max-handoffs'], '--max-handoffs', { zero: true, fallback: 3 }),
      executable: options.executable, signal: abort.signal,
      onEvent(event) {
        const text = progressText(event)
        if (text) process.stderr.write(text)
      },
    })
  } finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  if (result.outcome === 'cancelled') process.exitCode = 130
  else if (result.outcome === 'error') process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stderr.write(`[session-handoff] ${error.message}\n`); process.exitCode = 1 })
}
