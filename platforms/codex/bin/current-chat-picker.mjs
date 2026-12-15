#!/usr/bin/env node
/** Local numbered selection only; never launches or messages a chat. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CurrentChatPicker } from '../shared/current-chat-picker.mjs'

export function parsePickerArgs(args) {
  const [command = 'help', ...tail] = args
  const allowed = { list: [], capture: ['entries-file'], resolve: ['selection', 'snapshot'], choose: ['selection', 'snapshot'], accept: ['selection', 'snapshot', 'summary-file', 'cwd'], mark: ['record', 'outcome'], help: [] }
  if (!Object.hasOwn(allowed, command)) throw new Error(`Unknown command: ${command}`)
  const options = {}
  for (let index = 0; index < tail.length; index++) {
    const flag = tail[index], name = flag.slice(2), value = tail[++index]
    if (!flag.startsWith('--') || !['target-session', 'codex-home', 'state-dir', ...allowed[command]].includes(name) || Object.hasOwn(options, name) || !value || value.startsWith('--') || value.includes('\0')) throw new Error(`Invalid option: ${flag}`)
    options[name] = value
  }
  options['target-session'] ??= process.env.CODEX_THREAD_ID ?? process.env.CODEX_SESSION_ID
  if (command !== 'help' && !options['target-session']) throw new Error('Current chat ID is unavailable; supply --target-session from verified host context')
  for (const name of ({ capture: ['entries-file'], resolve: ['selection'], choose: ['selection'], accept: ['selection', 'summary-file', 'cwd'], mark: ['record', 'outcome'] }[command] ?? [])) if (!options[name]) throw new Error(`--${name} is required`)
  return { command, options }
}
function readInput(file, limit) { if (fs.statSync(file).size > limit) throw new Error('Input exceeds the read limit'); return fs.readFileSync(file, 'utf8') }
export async function main(args = process.argv.slice(2)) {
  const { command, options } = parsePickerArgs(args)
  if (command === 'help') { console.log('current-chat-picker.mjs list|capture|resolve|choose|accept|mark --target-session UUID. list reads all unarchived local logs; capture --entries-file JSON records all native-list pages; choose reads local history; accept --summary-file FILE --cwd DIR saves native history already read in this chat. No chat is created or messaged.'); return }
  const picker = new CurrentChatPicker({ codexHome: options['codex-home'], stateDir: options['state-dir'] }), target = options['target-session']
  const result = command === 'list' ? await picker.list(target)
    : command === 'capture' ? await picker.capture(target, JSON.parse(readInput(options['entries-file'], 32 * 1024 * 1024)))
      : command === 'resolve' ? await picker.resolveActive(target, options.selection, options.snapshot)
        : command === 'choose' ? await picker.choose(target, options.selection, options.snapshot)
          : command === 'accept' ? await picker.acceptNative(target, options.selection, options.snapshot, { summary: readInput(options['summary-file'], 100 * 1024), cwd: options.cwd })
            : await picker.mark(target, options.record, options.outcome)
  console.log(JSON.stringify(result))
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1 })
