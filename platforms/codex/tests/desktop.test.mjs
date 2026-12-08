import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { DesktopStore, prepareDesktop, claimDesktop, queueDesktop, deliverDesktop, markDesktopUncertain } from '../shared/desktop.mjs'
import { executeDesktop, parseDesktopArgs } from '../bin/desktop-handoff.mjs'
import { parseArgs as parseLegacyArgs } from '../bin/handoff.mjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../bin/desktop-handoff.mjs', import.meta.url))

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-handoff-test-'))
  const cwd = path.join(directory, '原项目 with spaces')
  fs.mkdirSync(cwd)
  const stateDir = path.join(directory, 'state')
  const store = new DesktopStore(stateDir)
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return { directory, cwd, stateDir, store }
}

test('prepare stores durable summary and prompt with the original workspace and unique request token', async t => {
  const { cwd, store } = fixture(t)
  const summary = '目标：修复导出。限制：不要覆盖原文件。已完成：定位问题。下一步：修复后运行验证。'
  const record = await prepareDesktop(store, { cwd, summary, sourceSessionId: 'source-chat', title: '继续导出修复' })
  assert.equal(record.phase, 'prepared')
  assert.equal(record.cwd, cwd)
  assert.equal(record.sourceSessionId, 'source-chat')
  assert.equal(record.title, record.token)
  assert.equal(record.sourceTitle, '继续导出修复')
  assert.equal(record.prompt.split('\n')[0], record.title)
  assert.match(record.title, /^handoff-[0-9a-f]{12}$/)
  assert.equal(fs.readFileSync(record.summaryPath, 'utf8'), summary)
  assert.equal(fs.readFileSync(record.promptPath, 'utf8'), record.prompt)
  assert.deepEqual(JSON.parse(fs.readFileSync(record.recordPath, 'utf8')), record)
  assert.ok(record.prompt.includes(cwd))
  assert.ok(record.prompt.includes(summary))
  assert.ok(record.prompt.includes(record.token))
  assert.equal(record.targetThreadId, null)
  assert.equal(record.clientThreadId, null)
})

test('a second preparation from the same source is a distinct current snapshot', async t => {
  const { cwd, store } = fixture(t)
  const first = await prepareDesktop(store, { cwd, summary: 'Earlier progress', sourceSessionId: 'same-source' })
  const next = await prepareDesktop(store, { cwd, summary: 'Latest progress and next action', sourceSessionId: 'same-source' })
  assert.notEqual(first.id, next.id)
  assert.notEqual(first.token, next.token)
  assert.equal(store.read(first.id).summary, 'Earlier progress')
  assert.equal(store.read(next.id).summary, 'Latest progress and next action')
})

test('unknown source is supported and remains null', async t => {
  const { cwd, store } = fixture(t)
  const record = await prepareDesktop(store, { cwd, summary: 'Continue the task.' })
  assert.equal(record.sourceSessionId, null)
  assert.equal(record.phase, 'prepared')
})

test('claim allows one attempt and survives reopening the state store', async t => {
  const { cwd, store, stateDir } = fixture(t)
  const record = await prepareDesktop(store, { cwd, summary: 'Continue.' })
  const first = await claimDesktop(store, record.id)
  assert.equal(first.launchAllowed, true)
  assert.equal(first.record.phase, 'launching')
  const next = await claimDesktop(new DesktopStore(stateDir), record.id)
  assert.equal(next.launchAllowed, false)
  assert.deepEqual(next.record, first.record)
})

test('simultaneous claims allow only one creation attempt', async t => {
  const { cwd, store, stateDir } = fixture(t)
  const record = await prepareDesktop(store, { cwd, summary: 'Continue.' })
  const results = await Promise.all(Array.from({ length: 8 }, () => claimDesktop(new DesktopStore(stateDir), record.id)))
  assert.equal(results.filter(result => result.launchAllowed).length, 1)
  assert.ok(results.every(result => result.record.phase === 'launching'))
})

test('independent CLI processes cannot claim the same record twice', async t => {
  const { cwd, store, stateDir } = fixture(t)
  const record = await prepareDesktop(store, { cwd, summary: 'Continue.' })
  const args = [cli, 'claim', '--record', record.id, '--state-dir', stateDir]
  const results = await Promise.all([exec(process.execPath, args), exec(process.execPath, args)])
  assert.equal(results.map(result => JSON.parse(result.stdout)).filter(result => result.launchAllowed).length, 1)
})

test('queued client identity stays separate from the verified target identity', async t => {
  const { cwd, store } = fixture(t)
  const record = await prepareDesktop(store, { cwd, summary: 'Continue.', sourceSessionId: 'source-chat' })
  await claimDesktop(store, record.id)
  const queued = await queueDesktop(store, record.id, 'queued-client')
  assert.equal(queued.phase, 'queued')
  assert.equal(queued.clientThreadId, 'queued-client')
  assert.equal(queued.targetThreadId, null)
  assert.equal((await claimDesktop(store, record.id)).launchAllowed, false)
  const delivered = await deliverDesktop(store, record.id, 'real-chat', 'local')
  assert.equal(delivered.phase, 'delivered')
  assert.equal(delivered.clientThreadId, 'queued-client')
  assert.equal(delivered.targetThreadId, 'real-chat')
  assert.equal(delivered.targetHostId, 'local')
})

test('a natively resolved target may share the queued identifier spelling', async t => {
  const { cwd, store } = fixture(t)
  const record = await prepareDesktop(store, { cwd, summary: 'Continue.' })
  await claimDesktop(store, record.id)
  const queued = await queueDesktop(store, record.id, 'eventual-chat-id')
  assert.equal(queued.targetThreadId, null)
  const delivered = await deliverDesktop(store, record.id, 'eventual-chat-id')
  assert.equal(delivered.targetThreadId, 'eventual-chat-id')
  assert.equal(delivered.clientThreadId, 'eventual-chat-id')
  assert.equal(delivered.phase, 'delivered')
})

test('target identity is immutable and identical delivery is idempotent', async t => {
  const { cwd, store } = fixture(t)
  const record = await prepareDesktop(store, { cwd, summary: 'Continue.', sourceSessionId: 'source' })
  await claimDesktop(store, record.id)
  await assert.rejects(deliverDesktop(store, record.id, 'source'), /differ from the source/)
  const first = await deliverDesktop(store, record.id, 'new-chat', 'local')
  assert.deepEqual(await deliverDesktop(store, record.id, 'new-chat', 'local'), first)
  await assert.rejects(deliverDesktop(store, record.id, 'another-chat', 'local'), /immutable/)
  await assert.rejects(deliverDesktop(store, record.id, 'new-chat', 'another-host'), /immutable/)
  assert.equal((await claimDesktop(store, record.id)).launchAllowed, false)
  await assert.rejects(markDesktopUncertain(store, record.id, 'late error'), /undelivered/)
})

test('uncertain launch cannot be retried and may be resolved to a verified target', async t => {
  const { cwd, store } = fixture(t)
  const record = await prepareDesktop(store, { cwd, summary: 'Continue.' })
  await claimDesktop(store, record.id)
  await markDesktopUncertain(store, record.id, 'Creation response timed out')
  const claim = await claimDesktop(store, record.id)
  assert.equal(claim.launchAllowed, false)
  assert.equal(claim.record.phase, 'uncertain')
  assert.equal(claim.record.error, 'Creation response timed out')
  const delivered = await deliverDesktop(store, record.id, 'verified-existing-target')
  assert.equal(delivered.phase, 'delivered')
  assert.equal(delivered.error, null)
})

test('delivery cannot be recorded without a prior claim', async t => {
  const { cwd, store } = fixture(t)
  const record = await prepareDesktop(store, { cwd, summary: 'Continue.' })
  await assert.rejects(deliverDesktop(store, record.id, 'target'), /claim the handoff/)
  await assert.rejects(queueDesktop(store, record.id, 'client'), /claim the handoff/)
  await assert.rejects(markDesktopUncertain(store, record.id), /attempted/)
  assert.equal(store.read(record.id).phase, 'prepared')
})

test('queued identity cannot be replaced during recovery', async t => {
  const { cwd, store } = fixture(t)
  const record = await prepareDesktop(store, { cwd, summary: 'Continue.' })
  await claimDesktop(store, record.id)
  await queueDesktop(store, record.id, 'first-client')
  await markDesktopUncertain(store, record.id)
  await assert.rejects(queueDesktop(store, record.id, 'other-client'), /immutable/)
  await queueDesktop(store, record.id, 'first-client')
  assert.equal((await claimDesktop(store, record.id)).launchAllowed, false)
})

test('invalid summaries, directories, identities and titles fail without creating records', async t => {
  const { cwd, store, stateDir } = fixture(t)
  for (const summary of ['', '  \n', 'x'.repeat(20001)]) await assert.rejects(prepareDesktop(store, { cwd, summary }), /summary/)
  await assert.rejects(prepareDesktop(store, { cwd: 'relative-directory', summary: 'Continue.' }), /absolute/)
  await assert.rejects(prepareDesktop(store, { cwd: path.join(cwd, 'missing'), summary: 'Continue.' }), /ENOENT/)
  await assert.rejects(prepareDesktop(store, { cwd, summary: 'Continue.', sourceSessionId: 'bad id' }), /identifier/)
  await assert.rejects(prepareDesktop(store, { cwd, summary: 'Continue.', title: '' }), /title/)
  assert.throws(() => new DesktopStore(''), /nonempty path/)
  assert.throws(() => store.read('../anything'), /invalid.*record ID/)
  assert.equal(fs.existsSync(stateDir), false)
})

test('CLI uses explicit source identity first, then environment, and permits missing identity', async t => {
  const { directory, cwd, stateDir } = fixture(t)
  const file = path.join(directory, 'summary.md')
  fs.writeFileSync(file, '\uFEFF目标与下一步：继续验证。', 'utf8')
  const args = ['prepare', '--summary-file', file, '--cwd', cwd, '--state-dir', stateDir]
  assert.equal((await executeDesktop([...args, '--source-session', 'explicit'], { CODEX_THREAD_ID: 'from-env' })).sourceSessionId, 'explicit')
  assert.equal((await executeDesktop(args, { CODEX_THREAD_ID: 'from-env' })).sourceSessionId, 'from-env')
  const record = await executeDesktop(args, {})
  assert.equal(record.sourceSessionId, null)
  assert.equal(record.summary, '目标与下一步：继续验证。')
  assert.deepEqual(await executeDesktop(['status', '--record', record.id, '--state-dir', stateDir], {}), record)
})

test('CLI rejects malformed arguments and missing or invalid UTF-8 input', async t => {
  const { directory, cwd, stateDir } = fixture(t)
  for (const args of [
    ['launch'], ['claim'], ['prepare', '--cwd', cwd], ['status', '--record', 'x', '--record', 'y'],
    ['claim', '--record', 'x', '--auto'], ['prepare', '--summary-file', '', '--cwd', cwd],
    ['status', '--record', 'x', '--state-dir', ''],
  ]) assert.throws(() => parseDesktopArgs(args))
  await assert.rejects(executeDesktop(['prepare', '--summary-file', path.join(directory, 'missing'), '--cwd', cwd, '--state-dir', stateDir], {}), /ENOENT/)
  const invalid = path.join(directory, 'invalid.md')
  fs.writeFileSync(invalid, Buffer.from([0xc3, 0x28]))
  await assert.rejects(executeDesktop(['prepare', '--summary-file', invalid, '--cwd', cwd, '--state-dir', stateDir], {}), /encoded data|encoding/i)
  assert.equal(fs.existsSync(stateDir), false)
})

test('CLI reports errors through exit status and preserves simple JSON success output', async t => {
  const { directory, cwd, stateDir } = fixture(t)
  const file = path.join(directory, 'summary.md')
  fs.writeFileSync(file, 'Continue the original task.')
  const result = await exec(process.execPath, [cli, 'prepare', '--summary-file', file, '--cwd', cwd, '--state-dir', stateDir])
  const record = JSON.parse(result.stdout)
  assert.equal(record.phase, 'prepared')
  assert.equal(result.stderr, '')
  await assert.rejects(exec(process.execPath, [cli, 'claim']), error => error.code === 1 && /requires --record/.test(error.stderr))
})

test('legacy CLI argument parsing remains unchanged and rejects desktop-only commands', () => {
  assert.deepEqual(parseLegacyArgs(['start', '--record', '0123456789abcdef0123456789abcdef']), {
    command: 'start', options: { record: '0123456789abcdef0123456789abcdef' },
  })
  assert.throws(() => parseLegacyArgs(['claim']), /unknown command/)
})
