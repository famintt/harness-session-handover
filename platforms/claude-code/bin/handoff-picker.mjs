#!/usr/bin/env node
/** Read local choices and prepare one selected source for this receiving chat. */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ClaudePicker } from '../shared/claude-picker.mjs'

export function parsePickerArgs(args) {
  const [command = 'help', ...tail] = args
  const allowed = { list: ['target-session'], choose: ['target-session', 'selection', 'snapshot'], mark: ['target-session', 'record', 'outcome'], help: [] }
  if (!Object.hasOwn(allowed, command)) throw new Error(`Unknown picker command: ${command}`)
  const options = {}
  for (let i = 0; i < tail.length; i++) {
    const name = tail[i].slice(2)
    if (!tail[i].startsWith('--') || ![...allowed[command], 'state-dir', 'claude-home'].includes(name) || Object.hasOwn(options, name)) throw new Error(`Unknown or duplicate option: ${tail[i]}`)
    const value = tail[++i]
    if (!value || value.startsWith('--') || value.includes('\0')) throw new Error(`--${name} requires a value`)
    options[name] = value
  }
  const required = { list: ['target-session'], choose: ['target-session', 'selection'], mark: ['target-session', 'record', 'outcome'], help: [] }
  for (const name of required[command]) if (!options[name]) throw new Error(`--${name} is required`)
  return { command, options }
}

export async function main(args = process.argv.slice(2)) {
  const { command, options } = parsePickerArgs(args)
  if (command === 'help') {
    console.log('handoff-picker.mjs list --target-session UUID\nhandoff-picker.mjs choose --target-session UUID --selection N [--snapshot UUID]\nhandoff-picker.mjs mark --target-session UUID --record UUID --outcome accepted|uncertain\nCommon: --claude-home DIR --state-dir DIR. Only local history and state are used; no chat is created or messaged.')
    return
  }
  const picker = new ClaudePicker({ claudeHome: options['claude-home'], stateDir: options['state-dir'] })
  const result = command === 'list' ? await picker.list(options['target-session'])
    : command === 'choose' ? await picker.choose(options['target-session'], options.selection, options.snapshot)
      : await picker.mark(options['target-session'], options.record, options.outcome)
  console.log(JSON.stringify(result))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1 })
