import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const TARGET = '11111111-1111-4111-8111-111111111111'
const SOURCE = '22222222-2222-4222-8222-222222222222'
const RECORD = '33333333-3333-4333-8333-333333333333'
const SNAPSHOT = '44444444-4444-4444-8444-444444444444'

async function setup($: Engine, on: On, options: { duplicate?: boolean } = {}) {
  const calls: string[][] = [], prompts: string[] = []
  let command = false
  on('session.start', (_, event) => ({ cwd: event.cwd }))
  on('session.id', () => ({ value: TARGET }))
  on('command.list', () => ({ value: command ? [{ name: 'handoff', description: 'Local recovery', source: 'plugin', plugin: 'harness-session-handover' }] : [] }))
  on('command.register', (_, event) => {
    expect(event.immediate).toBe(undefined)
    expect(event.isTerminalOnly).toBe(undefined)
    command = true
    return { value: { command: event.name } }
  })
  on('process.run', (_, event) => {
    calls.push([...event.argv])
    expect(event.argv[0]).toBe('node')
    const body = event.argv[1].endsWith('/open-handoff-panel.mjs') ? { ok: true, ready: true, url: 'http://127.0.0.1:12345/#token' }
      : event.argv[2] === 'list' ? { snapshotId: SNAPSHOT, text: '1. Saved conversation', context: 'Fixed snapshot for target.' }
        : event.argv[2] === 'choose' ? options.duplicate ? { status: 'already-selected' } : { status: 'prepared', recordId: RECORD, sourceSessionId: SOURCE, targetSessionId: TARGET, title: 'handoff-333333333333', prompt: 'Continue the selected original task.' }
          : { status: 'recorded' }
    return { value: { exitCode: 0, stdout: JSON.stringify(body), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('prompt.submit', (_, event) => {
    prompts.push(event.text)
    return { text: event.text, origin: event.origin }
  })
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  return { calls, prompts }
}

const run = ($: Engine, args: string) => $.command.run({ command: 'handoff', args, origin: { kind: 'composer' }, presentation: { columns: 80, isFullscreen: false } })

test('native bare handoff displays local choices and adds context without a prompt turn', async ($, on) => {
  const f = await setup($, on)
  const result = await run($, '')
  expect(result.text).toBe('1. Saved conversation')
  expect(result.isTextDisplayOnly).toBe(true)
  expect(result.context).toEqual(['Fixed snapshot for target.'])
  expect(f.calls[0].slice(2)).toEqual(['list', '--target-session', TARGET])
  expect(f.prompts.length).toBe(0)
})

test('native selection either queues locally or keeps one context block for the next user message', async ($, on) => {
  const f = await setup($, on)
  const result = await run($, '1')
  expect(result.isTextDisplayOnly).toBe(true)
  expect([...f.prompts, ...(result.context ?? [])]).toEqual(['Continue the selected original task.'])
  expect(f.calls[1].slice(2)).toEqual(['mark', '--target-session', TARGET, '--record', RECORD, '--outcome', f.prompts.length ? 'accepted' : 'uncertain'])
  expect(result.text).toMatch(f.prompts.length ? '送入当前聊天队列' : '发送“继续”')
})

test('native context staging keeps uncertain state until a later turn actually receives it', async ($, on) => {
  const f = await setup($, on)
  const result = await run($, '1')
  expect(result.text).toMatch(f.prompts.length ? '送入当前聊天队列' : '已载入当前聊天')
  expect(f.calls[1].at(-1)).toBe(f.prompts.length ? 'accepted' : 'uncertain')
})

test('native repeated choice does not resubmit a stored attempt', async ($, on) => {
  const f = await setup($, on, { duplicate: true })
  expect((await run($, '1')).isTextDisplayOnly).toBe(true)
  expect(f.prompts.length).toBe(0)
  expect(f.calls.length).toBe(1)
})

test('native panel uses the fixed opener and creates no prompt turn', async ($, on) => {
  const f = await setup($, on)
  expect((await run($, 'panel')).isTextDisplayOnly).toBe(true)
  expect(f.calls[0][1].endsWith('/open-handoff-panel.mjs')).toBe(true)
  expect(f.calls[0].length).toBe(2)
  expect(f.prompts.length).toBe(0)
})
