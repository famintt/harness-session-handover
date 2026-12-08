#!/usr/bin/env node
/** Prepare and record desktop handoffs; desktop tools perform the actual chat creation. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DesktopStore, prepareDesktop, claimDesktop, queueDesktop, deliverDesktop, markDesktopUncertain } from '../shared/desktop.mjs'

export const HELP = `Desktop session handoff — save a fresh snapshot and track one creation attempt

node bin/desktop-handoff.mjs prepare --summary-file FILE --cwd ABSOLUTE_DIR [--source-session ID] [--title TITLE]
node bin/desktop-handoff.mjs status --record UUID
node bin/desktop-handoff.mjs claim --record UUID
node bin/desktop-handoff.mjs queued --record UUID --client-thread-id ID
node bin/desktop-handoff.mjs delivered --record UUID --thread-id ID [--host-id HOST]
node bin/desktop-handoff.mjs uncertain --record UUID [--error TEXT]

All commands accept --state-dir DIR (default ~/.session-handoff/desktop).
prepare uses CODEX_THREAD_ID if --source-session is omitted; otherwise an unknown source is allowed.
prepare saves summary and continuation prompt; it never launches anything.
The new chat title is record.token (handoff-ID); --title retains a source label only.
claim returns { launchAllowed, record }; create a chat only when launchAllowed is true.
Use the desktop create_thread tool with record.prompt and title: record.token, then record queued or delivered.
An uncertain attempt cannot be claimed again. Inspect its target before recovery.
`

const FLAGS = {
  help: [],
  prepare: ['summary-file', 'cwd', 'source-session', 'title', 'state-dir'],
  status: ['record', 'state-dir'],
  claim: ['record', 'state-dir'],
  queued: ['record', 'client-thread-id', 'state-dir'],
  delivered: ['record', 'thread-id', 'host-id', 'state-dir'],
  uncertain: ['record', 'error', 'state-dir'],
}
const REQUIRED = { prepare: ['summary-file', 'cwd'], status: ['record'], claim: ['record'], queued: ['record', 'client-thread-id'], delivered: ['record', 'thread-id'], uncertain: ['record'] }

export function parseDesktopArgs(args) {
  const [rawCommand = 'help', ...tail] = args
  const command = ['--help', '-h'].includes(rawCommand) ? 'help' : rawCommand
  if (!Object.hasOwn(FLAGS, command)) throw new Error(`unknown command ${command}`)
  const options = {}
  for (let index = 0; index < tail.length; index += 1) {
    const flag = tail[index]
    if (!flag.startsWith('--') || !FLAGS[command].includes(flag.slice(2))) throw new Error(`unexpected option ${flag} for ${command}`)
    const key = flag.slice(2)
    if (Object.hasOwn(options, key)) throw new Error(`duplicate option ${flag}`)
    const value = tail[++index]
    if (typeof value !== 'string' || !value.trim() || value.startsWith('--') || value.includes('\0')) throw new Error(`${flag} needs a nonempty value`)
    options[key] = value
  }
  for (const key of REQUIRED[command] ?? []) if (!Object.hasOwn(options, key)) throw new Error(`${command} requires --${key}`)
  return { command, options }
}

function readSummary(file) {
  const stat = fs.statSync(file)
  if (!stat.isFile()) throw new Error('summary file must be a regular file')
  if (stat.size > 100 * 1024) throw new Error('summary file exceeds 100 KiB')
  return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))
}

export async function executeDesktop(args, env = process.env) {
  const { command, options } = parseDesktopArgs(args)
  if (command === 'help') return HELP
  const store = new DesktopStore(options['state-dir'])
  const id = options.record
  if (command === 'prepare') return prepareDesktop(store, {
    summary: readSummary(options['summary-file']), cwd: options.cwd,
    sourceSessionId: options['source-session'] ?? (env.CODEX_THREAD_ID || null), title: options.title,
  })
  if (command === 'status') return store.read(id)
  if (command === 'claim') return claimDesktop(store, id)
  if (command === 'queued') return queueDesktop(store, id, options['client-thread-id'])
  if (command === 'delivered') return deliverDesktop(store, id, options['thread-id'], options['host-id'])
  return markDesktopUncertain(store, id, options.error)
}

export async function main(args = process.argv.slice(2)) {
  const result = await executeDesktop(args)
  process.stdout.write(typeof result === 'string' ? result : JSON.stringify(result, null, 2) + '\n')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stderr.write(`[session-handoff] ${error.message}\n`); process.exitCode = 1 })
}
