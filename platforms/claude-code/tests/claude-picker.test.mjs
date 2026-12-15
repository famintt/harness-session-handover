import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { ClaudePicker } from '../shared/claude-picker.mjs'
import { parsePickerArgs } from '../bin/handoff-picker.mjs'

const run = promisify(execFile)
const script = fileURLToPath(new URL('../bin/handoff-picker.mjs', import.meta.url))
const A = '550e8400-e29b-41d4-a716-446655440000'
const B = '550e8400-e29b-41d4-a716-446655440001'
const TARGET = '550e8400-e29b-41d4-a716-446655440002'
const OTHER = '550e8400-e29b-41d4-a716-446655440003'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-picker-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const claudeHome = path.join(root, 'Claude home 中文'), project = path.join(claudeHome, 'projects', 'project'), stateDir = path.join(root, 'picker state')
  fs.mkdirSync(project, { recursive: true })
  const settings = path.join(claudeHome, 'settings.json'), settingsText = JSON.stringify({ model: 'chosen-model', permissions: { defaultMode: 'plan' } })
  fs.writeFileSync(settings, settingsText)
  const file = id => path.join(project, `${id}.jsonl`)
  const seed = (id, title, timestamp) => {
    const rows = [{ type: 'user', sessionId: id, cwd: root, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: title } },
      { type: 'assistant', sessionId: id, cwd: root, uuid: `${id}-answer`, message: { role: 'assistant', model: 'actual-model', content: [{ type: 'thinking', thinking: 'DO NOT COPY THIS PRIVATE REASONING' }, { type: 'text', text: `Completed progress for ${id}; next run the remaining test.` }] } }]
    fs.writeFileSync(file(id), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    fs.utimesSync(file(id), timestamp, timestamp)
  }
  const archive = id => {
    const directory = path.join(project, id)
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'archived.json'), JSON.stringify({ archived: true, at: '2026-06-01T00:00:00Z' }))
  }
  seed(A, 'Original goal A', 1000)
  seed(B, 'Original goal B', 2000)
  const options = { claudeHome, stateDir }
  return { root, claudeHome, project, stateDir, file, seed, archive, options, settings, settingsText, picker: new ClaudePicker(options) }
}

test('list persists immutable numbered snapshots and target latest index without altering sources', async t => {
  const f = fixture(t), beforeA = fs.readFileSync(f.file(A)), beforeB = fs.readFileSync(f.file(B))
  const first = await f.picker.list(TARGET)
  assert.deepEqual(first.entries.map(x => [x.number, x.id]), [[1, B], [2, A]])
  const snapshotFile = f.picker.file('snapshots', first.snapshotId), saved = fs.readFileSync(snapshotFile, 'utf8')
  assert.equal(JSON.parse(saved).targetSessionId, TARGET)
  assert.equal(JSON.parse(fs.readFileSync(f.picker.file('latest', TARGET), 'utf8')).snapshotId, first.snapshotId)
  assert.ok(first.context.includes(first.snapshotId))
  assert.match(first.context, /--snapshot/)
  assert.match(first.context, /自然语言/)
  assert.match(first.context, /不要调用 prompt\.submit/)
  fs.utimesSync(f.file(A), 3000, 3000)
  const latest = await f.picker.list(TARGET)
  assert.deepEqual(latest.entries.map(x => x.id), [A, B])
  assert.notEqual(first.snapshotId, latest.snapshotId)
  assert.equal(fs.readFileSync(snapshotFile, 'utf8'), saved)
  const selected = await f.picker.choose(TARGET, '1', first.snapshotId)
  assert.equal(selected.sourceSessionId, B)
  assert.deepEqual(fs.readFileSync(f.file(A)), beforeA)
  assert.deepEqual(fs.readFileSync(f.file(B)), beforeB)
  assert.equal(fs.readFileSync(f.settings, 'utf8'), f.settingsText)
})

test('choose without snapshot uses this target latest listing and never an implicit newest source', async t => {
  const f = fixture(t)
  await assert.rejects(f.picker.choose(TARGET, '1'), /Run \/handoff/)
  await f.picker.list(TARGET)
  fs.utimesSync(f.file(A), 9000, 9000)
  const selected = await f.picker.choose(TARGET, '1')
  assert.equal(selected.sourceSessionId, B)
})

test('a display limit cannot displace a numbered source when a newer chat appears', async t => {
  const fixtureData = fixture(t)
  const picker = new ClaudePicker({ ...fixtureData.options, historyOptions: { limit: 1 } })
  const listing = await picker.list(TARGET)
  assert.deepEqual(listing.entries.map(entry => entry.id), [B])
  fixtureData.seed(OTHER, 'Newer chat', 3000)
  const selected = await picker.choose(TARGET, '1', listing.snapshotId)
  assert.equal(selected.sourceSessionId, B)
  assert.match(selected.prompt, /Original goal B/)
})

test('choosing one source only opens that transcript', async t => {
  const { picker } = fixture(t)
  const listing = await picker.list(TARGET)
  const reads = t.mock.method(fs, 'createReadStream')
  await picker.choose(TARGET, '1', listing.snapshotId)
  const transcripts = reads.mock.calls.map(call => path.basename(call.arguments[0]))
  assert.deepEqual([...new Set(transcripts)], [`${B}.jsonl`])
})

test('a source archived during extraction cannot leave a selection receipt', async context => {
  const { picker, archive, stateDir } = fixture(context)
  const listing = await picker.list(TARGET)
  const open = fs.createReadStream
  context.mock.method(fs, 'createReadStream', (...args) => {
    const stream = open(...args)
    stream.once('data', () => archive(B))
    return stream
  })
  await assert.rejects(picker.choose(TARGET, '1', listing.snapshotId), /missing or archived/)
  assert.equal(fs.existsSync(path.join(stateDir, 'selections')), false)
})

test('choosing rechecks excluded, archived and newly ambiguous sources before creating a receipt', async t => {
  const { picker, options, claudeHome, file, stateDir } = fixture(t)
  const listing = await picker.list(TARGET)
  for (const historyOptions of [{ excludeSessionId: B.toUpperCase() }, { archivedSessionIds: new Set([B.toUpperCase()]) }]) {
    const restarted = new ClaudePicker({ ...options, historyOptions })
    await assert.rejects(restarted.choose(TARGET, '1', listing.snapshotId), /missing or archived/)
  }
  const duplicate = path.join(claudeHome, 'projects', 'duplicate')
  fs.mkdirSync(duplicate)
  fs.copyFileSync(file(B), path.join(duplicate, `${B.toUpperCase()}.jsonl`))
  await assert.rejects(picker.choose(TARGET, '1', listing.snapshotId), /missing or archived/)
  assert.equal(fs.existsSync(path.join(stateDir, 'selections')), false)
})

test('list includes the current chat but choose rejects itself, foreign targets and history roots', async t => {
  const f = fixture(t)
  f.seed(TARGET, 'Current chat', 3000)
  const snapshot = await f.picker.list(TARGET)
  assert.equal(snapshot.entries[0].id, TARGET)
  assert.match(snapshot.text, /当前聊天，不能选择自身/)
  await assert.rejects(f.picker.choose(TARGET, '1', snapshot.snapshotId), /must differ/)
  await assert.rejects(f.picker.choose(OTHER, '2', snapshot.snapshotId), /different target chat/)
  const foreign = new ClaudePicker({ ...f.options, claudeHome: path.join(f.root, 'other-home') })
  await assert.rejects(foreign.choose(TARGET, '2', snapshot.snapshotId), /different target chat or Claude history directory/)
  assert.equal(fs.existsSync(path.join(f.stateDir, 'selections')), false)
})

test('archive is checked again after listing and a removed source cannot fall back to another chat', async t => {
  const f = fixture(t), snapshot = await f.picker.list(TARGET)
  f.archive(B)
  await assert.rejects(f.picker.choose(TARGET, '1', snapshot.snapshotId), /missing or archived/)
  fs.unlinkSync(f.file(A))
  await assert.rejects(f.picker.choose(TARGET, '2', snapshot.snapshotId), /missing or archived/)
  assert.deepEqual((await f.picker.list(TARGET)).entries, [])
  assert.equal(fs.existsSync(path.join(f.stateDir, 'records')), false)
})

test('prepared prompt embeds the latest summary and matches its stored prompt file and record', async t => {
  const f = fixture(t), snapshot = await f.picker.list(TARGET)
  fs.appendFileSync(f.file(B), JSON.stringify({ type: 'user', sessionId: B, cwd: f.root, message: { role: 'user', content: 'LATEST USER CORRECTION: preserve the design.' } }) + '\n')
  const selected = await f.picker.choose(TARGET, 1, snapshot.snapshotId)
  assert.equal(selected.status, 'prepared')
  assert.equal(selected.targetSessionId, TARGET)
  assert.match(selected.title, /^handoff-[a-f0-9]{12}$/)
  assert.equal(selected.prompt.split('\n')[0], selected.title)
  assert.match(selected.prompt, /只在当前聊天接续/)
  assert.match(selected.prompt, /Original goal B/)
  assert.match(selected.prompt, /LATEST USER CORRECTION/)
  assert.doesNotMatch(selected.prompt, /DO NOT COPY THIS PRIVATE REASONING/)
  const record = f.picker.store.read(selected.recordId)
  assert.equal(record.targetThreadId, TARGET)
  assert.equal(record.prompt, selected.prompt)
  assert.equal(fs.readFileSync(record.promptPath, 'utf8'), selected.prompt)
  assert.equal(fs.readFileSync(selected.summaryPath, 'utf8'), record.summary)
  assert.ok(selected.prompt.includes(record.summary))
  assert.equal(record.pickerSnapshotId, snapshot.snapshotId)
})

test('concurrent choices and process restart return the prompt only once per target and source', async t => {
  const f = fixture(t), snapshot = await f.picker.list(TARGET)
  const requests = Array.from({ length: 4 }, () => new ClaudePicker(f.options).choose(TARGET, 1, snapshot.snapshotId))
  const results = await Promise.all(requests)
  assert.equal(results.filter(x => x.status === 'prepared').length, 1)
  const prepared = results.find(x => x.status === 'prepared')
  assert.equal(new Set(results.map(x => x.recordId)).size, 1)
  for (const reused of results.filter(x => x.status === 'already-selected')) assert.equal(Object.hasOwn(reused, 'prompt'), false)
  const afterRestart = await new ClaudePicker(f.options).choose(TARGET, B, snapshot.snapshotId)
  assert.equal(afterRestart.status, 'already-selected')
  assert.equal(afterRestart.recordId, prepared.recordId)
  assert.equal(Object.hasOwn(afterRestart, 'prompt'), false)
  assert.equal(fs.readdirSync(path.join(f.stateDir, 'selections')).length, 1)
  const otherListing = await f.picker.list(OTHER)
  const otherChoice = await f.picker.choose(OTHER, B, otherListing.snapshotId)
  assert.equal(otherChoice.status, 'prepared')
  assert.notEqual(otherChoice.recordId, prepared.recordId)
})

test('failed prompt persistence cannot issue an injection receipt or a successful response', async t => {
  const f = fixture(t), snapshot = await f.picker.list(TARGET)
  const original = f.picker.store.write.bind(f.picker.store)
  f.picker.store.write = record => {
    if (record.targetThreadId === TARGET) throw new Error('simulated record write failure')
    return original(record)
  }
  await assert.rejects(f.picker.choose(TARGET, 1, snapshot.snapshotId), /simulated record write failure/)
  assert.equal(fs.existsSync(path.join(f.stateDir, 'selections')), false)
  f.picker.store.write = original
  const result = await f.picker.choose(TARGET, 1, snapshot.snapshotId)
  assert.equal(result.status, 'prepared')
})

test('mark verifies target ownership and preserves accepted over concurrent or later uncertainty', async t => {
  const f = fixture(t), snapshot = await f.picker.list(TARGET)
  const selected = await f.picker.choose(TARGET, 1, snapshot.snapshotId)
  await assert.rejects(f.picker.mark(OTHER, selected.recordId, 'accepted'), /different receiving chat/)
  await assert.rejects(f.picker.mark(TARGET, selected.recordId, 'finished'), /outcome must/)
  const results = await Promise.allSettled([
    new ClaudePicker(f.options).mark(TARGET, selected.recordId, 'accepted'),
    new ClaudePicker(f.options).mark(TARGET, selected.recordId, 'uncertain'),
  ])
  assert.equal(results[0].status, 'fulfilled')
  assert.equal(f.picker.store.read(selected.recordId).phase, 'accepted')
  await assert.rejects(f.picker.mark(TARGET, selected.recordId, 'uncertain'), /cannot be changed back/)
  assert.equal((await f.picker.mark(TARGET, selected.recordId, 'accepted')).status, 'accepted')
  const repeat = await f.picker.choose(TARGET, 1, snapshot.snapshotId)
  assert.equal(repeat.outcome, 'accepted')
  assert.equal(Object.hasOwn(repeat, 'prompt'), false)
})

test('uncertain injection stays blocked and may later be explicitly confirmed accepted', async t => {
  const f = fixture(t), snapshot = await f.picker.list(TARGET)
  const selected = await f.picker.choose(TARGET, 1, snapshot.snapshotId)
  assert.equal((await f.picker.mark(TARGET, selected.recordId, 'uncertain')).status, 'uncertain')
  const repeat = await new ClaudePicker(f.options).choose(TARGET, 1, snapshot.snapshotId)
  assert.equal(repeat.status, 'already-selected')
  assert.equal(repeat.outcome, 'uncertain')
  assert.equal(Object.hasOwn(repeat, 'prompt'), false)
  await f.picker.mark(TARGET, selected.recordId, 'accepted')
  assert.equal(f.picker.store.read(selected.recordId).phase, 'accepted')
})

test('malformed or duplicated snapshot mappings fail closed without choosing another source', async t => {
  const f = fixture(t), snapshot = await f.picker.list(TARGET)
  const file = f.picker.file('snapshots', snapshot.snapshotId), body = JSON.parse(fs.readFileSync(file, 'utf8'))
  body.entries[1].id = body.entries[0].id
  fs.writeFileSync(file, JSON.stringify(body))
  await assert.rejects(f.picker.choose(TARGET, 1, snapshot.snapshotId), /快照无效/)
  assert.equal(fs.existsSync(path.join(f.stateDir, 'records')), false)
})

test('CLI requires explicit target and selection and rejects recovery or permission switches', async t => {
  const f = fixture(t)
  for (const args of [['list'], ['choose', '--target-session', TARGET], ['list', '--target-session', TARGET, '--stopped'], ['choose', '--target-session', TARGET, '--selection', '1', '--model', 'fake'], ['mark', '--target-session', TARGET, '--record', A], ['recover']]) assert.throws(() => parsePickerArgs(args))
  await assert.rejects(run(process.execPath, [script, 'choose', '--target-session', TARGET, '--selection', '1', '--state-dir', f.stateDir, '--claude-home', f.claudeHome]), error => error.code === 1 && /Run \/handoff/.test(error.stderr) && !error.stdout.trim())
  await assert.rejects(run(process.execPath, [script, 'list', '--target-session', '../escape', '--state-dir', f.stateDir, '--claude-home', f.claudeHome]), error => error.code === 1 && /Invalid target session UUID/.test(error.stderr))
})

test('CLI list choose and mark use a custom history root and emit only one prompt across invocations', async t => {
  const f = fixture(t)
  const invoke = async args => {
    const output = await run(process.execPath, [script, ...args, '--state-dir', f.stateDir], { env: { ...process.env, CLAUDE_CONFIG_DIR: f.claudeHome }, windowsHide: true })
    return JSON.parse(output.stdout.trim())
  }
  const listing = await invoke(['list', '--target-session', TARGET])
  const selected = await invoke(['choose', '--target-session', TARGET, '--selection', '1', '--snapshot', listing.snapshotId])
  assert.equal(selected.status, 'prepared')
  assert.equal(selected.sourceSessionId, B)
  const marked = await invoke(['mark', '--target-session', TARGET, '--record', selected.recordId, '--outcome', 'accepted'])
  assert.equal(marked.status, 'accepted')
  const again = await invoke(['choose', '--target-session', TARGET, '--selection', '1', '--snapshot', listing.snapshotId])
  assert.equal(again.status, 'already-selected')
  assert.equal(Object.hasOwn(again, 'prompt'), false)
  assert.equal(fs.readFileSync(f.settings, 'utf8'), f.settingsText)
})
