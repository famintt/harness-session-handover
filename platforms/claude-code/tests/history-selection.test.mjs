import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { listClaudeChats, readClaudeChat, createClaudeChatSnapshot, resolveClaudeChatSelection } from '../shared/claude-history.mjs'

const id = number => `550e8400-e29b-41d4-a716-${String(number).padStart(12, '0')}`
const BEFORE = '2026-12-01T10:00:00.000Z', ARCHIVED = '2026-12-02T10:00:00.000+00:00', AFTER = '2026-12-03T10:00:00.000Z'
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-history-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const claudeHome = path.join(root, 'claude'), project = path.join(claudeHome, 'projects', 'test')
  fs.mkdirSync(project, { recursive: true })
  const row = (sessionId, extra = {}) => ({ type: 'user', sessionId, cwd: root, timestamp: BEFORE, message: { content: `Goal ${sessionId}` }, ...extra })
  const chat = (number, rows, modified = BEFORE) => {
    const sessionId = id(number), file = path.join(project, `${sessionId}.jsonl`)
    fs.writeFileSync(file, (rows || [row(sessionId), row(sessionId, { type: 'assistant', message: { content: 'progress', model: 'test-model' } })]).map(value => JSON.stringify(value)).join('\n') + '\n')
    fs.utimesSync(file, new Date(modified), new Date(modified))
    return file
  }
  const archive = (number, value = { archived: true, at: ARCHIVED }) => {
    const folder = path.join(project, id(number)); fs.mkdirSync(folder, { recursive: true })
    const file = path.join(folder, 'archived.json')
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
    return file
  }
  const database = state => {
    const file = path.join(root, 'state.vscdb'), db = new DatabaseSync(file)
    db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)')
    db.prepare('INSERT INTO ItemTable(key,value) VALUES (?,?)').run('Anthropic.claude-code', typeof state === 'string' || Buffer.isBuffer(state) ? state : JSON.stringify(state))
    db.close()
    return file
  }
  return { root, claudeHome, project, row, chat, archive, database }
}

test('all unarchived chats are listed by default, with deterministic ties and no 50/200 cap', async t => {
  const f = fixture(t)
  for (let number = 205; number >= 1; number--) f.chat(number)
  f.archive(1); f.archive(2)
  const chats = await listClaudeChats({ claudeHome: f.claudeHome })
  assert.equal(chats.length, 203)
  assert.equal(chats[0].id, id(3)); assert.equal(chats.at(-1).id, id(205))
  const limited = await listClaudeChats({ claudeHome: f.claudeHome, limit: 2 })
  assert.deepEqual(limited.map(value => value.id), [id(3), id(4)])
  assert.equal((await listClaudeChats({ claudeHome: f.claudeHome, limit: 201 })).length, 201)
})

test('native archive records require a bounded valid schema, and explicit reads remain available', async t => {
  const f = fixture(t)
  for (let number = 1; number <= 8; number++) f.chat(number)
  f.archive(1)
  f.archive(2, { archived: false, at: ARCHIVED })
  f.archive(3, { archived: true, at: 'yesterday' })
  f.archive(4, { archived: true, at: '2026-12-02T10:00:00' })
  f.archive(5, { archived: 'true', at: ARCHIVED })
  f.archive(6, 'x'.repeat(4097))
  f.archive(7, '{')
  f.archive(8, { archived: true, at: '2026-02-30T10:00:00.000Z' })
  assert.deepEqual((await listClaudeChats({ claudeHome: f.claudeHome })).map(value => value.id), [2, 3, 4, 5, 6, 7, 8].map(id))
  assert.equal((await readClaudeChat({ claudeHome: f.claudeHome, sessionId: id(1) })).id, id(1))
})

test('only later eligible human input reactivates a native archive', async t => {
  const f = fixture(t), cases = [
    [{ timestamp: AFTER }, true],
    [{ timestamp: ARCHIVED }, false],
    [{ timestamp: AFTER, origin: { kind: 'human' } }, true],
    [{ timestamp: AFTER, origin: { kind: 'sdk' } }, false],
    [{ timestamp: AFTER, origin: { kind: 'unknown' } }, false],
    [{ timestamp: AFTER, turnOrigin: 'sdk' }, false],
    [{ timestamp: AFTER, turnOrigin: 'unknown' }, false],
    [{ timestamp: AFTER, turnOrigin: 'human' }, true],
    [{ timestamp: AFTER, isMeta: true }, false],
    [{ timestamp: AFTER, isSidechain: true }, false],
    [{ timestamp: AFTER, isCompactSummary: true }, false],
    [{ timestamp: AFTER, persist: true }, false],
    [{ timestamp: AFTER, toolUseResult: {} }, false],
    [{ timestamp: AFTER, isVirtual: true }, false],
    [{ timestamp: AFTER, scheduledTaskId: 'schedule' }, false],
    [{ timestamp: AFTER, type: 'assistant' }, false],
    [{ timestamp: AFTER, message: { content: [{ type: 'tool_result', content: 'result' }] } }, false],
    [{ timestamp: AFTER, message: { content: '[Request interrupted by user]' } }, false],
    [{ timestamp: AFTER, message: { content: '<command-name>/help</command-name>' } }, false],
    [{ timestamp: AFTER, message: { content: '<system-reminder>injected</system-reminder>' } }, false],
    [{ timestamp: AFTER, message: { content: '<command-message>real command</command-message>' } }, true],
    [{ timestamp: AFTER, message: { content: '<bash-input>echo hello</bash-input>' } }, true],
    [{ timestamp: AFTER, message: { content: [{ type: 'image', source: {} }] } }, true],
    [{ timestamp: AFTER, message: { content: '<pasted_content id="ab12">\nreal input\n</pasted_content id="ab12">\n' } }, true]
  ]
  for (const [index, [extra]] of cases.entries()) {
    f.chat(index + 1, [f.row(id(index + 1)), f.row(id(index + 1), extra)])
    f.archive(index + 1)
  }
  const active = (await listClaudeChats({ claudeHome: f.claudeHome })).map(value => value.id)
  assert.deepEqual(active, cases.flatMap(([, expected], index) => expected ? [id(index + 1)] : []))
})

test('queued human commands reactivate archives but queued metadata and SDK prompts do not', async t => {
  const f = fixture(t)
  const cases = [
    [{ type: 'queued_command', prompt: 'continue', origin: { kind: 'human' } }, true],
    [{ type: 'queued_command', prompt: 'continue', origin: { kind: 'sdk' } }, false],
    [{ type: 'queued_command', prompt: 'continue', isMeta: true }, false],
    [{ type: 'queued_command', prompt: [{ type: 'document' }] }, true],
    [{ type: 'queued_command', prompt: '<command-name>/clear</command-name>', origin: { kind: 'human' } }, false]
  ]
  for (const [index, [attachment]] of cases.entries()) {
    const sessionId = id(index + 1)
    f.chat(index + 1, [f.row(sessionId), { type: 'attachment', sessionId, timestamp: AFTER, attachment }])
    f.archive(index + 1)
  }
  assert.deepEqual((await listClaudeChats({ claudeHome: f.claudeHome })).map(value => value.id), [id(1), id(4)])
})

test('a queued attachment flagged as metadata or SDK activity on the outer row cannot unarchive a chat', async context => {
  const { claudeHome, chat, row, archive } = fixture(context)
  const flags = [{ origin: { kind: 'sdk' } }, { isMeta: true }, { turnOrigin: 'sdk' }, { scheduledTaskId: 'scheduled' }]
  for (const [index, extra] of flags.entries()) {
    const sessionId = id(index + 1)
    chat(index + 1, [row(sessionId), { type: 'attachment', sessionId, timestamp: AFTER, attachment: { type: 'queued_command', prompt: 'automatic prompt' }, ...extra }])
    archive(index + 1)
  }
  assert.deepEqual(await listClaudeChats({ claudeHome }), [])
})

test('an archive marker that cannot be opened does not make the source selectable', async context => {
  const { claudeHome, chat, archive } = fixture(context)
  chat(1); chat(2); archive(1)
  const open = fs.promises.open
  context.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (path.basename(file) === 'archived.json') throw Object.assign(new Error('archive marker unavailable'), { code: 'EBUSY' })
    return open(file, ...args)
  })
  const chats = await listClaudeChats({ claudeHome })
  assert.deepEqual(chats.map(chat => chat.id), [id(2)])
  await assert.rejects(readClaudeChat({ claudeHome, sessionId: id(1), activeOnly: true }), /archive marker unavailable|missing or archived/)
  assert.equal((await readClaudeChat({ claudeHome, sessionId: id(1) })).id, id(1))
})

test('native and editor archives applied while reading later titles stay out of the numbered snapshot', async context => {
  const { claudeHome, chat, archive, database } = fixture(context)
  chat(1); chat(2); chat(3)
  const storage = database({ hiddenSessionIds: [] })
  const createReadStream = fs.createReadStream
  context.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (path.basename(file) === `${id(3)}.jsonl`) {
      archive(1)
      const editor = new DatabaseSync(storage)
      try { editor.prepare('UPDATE ItemTable SET value = ?').run(JSON.stringify({ hiddenSessionIds: [id(2)] })) }
      finally { editor.close() }
    }
    return createReadStream(file, ...args)
  })
  const snapshot = await createClaudeChatSnapshot({ claudeHome, vscodeStoragePaths: [storage] })
  assert.deepEqual(snapshot.entries.map(entry => [entry.number, entry.id]), [[1, id(3)]])
})

test('the display limit is filled with active chats after a mid-list archive', async context => {
  const { claudeHome, chat, archive } = fixture(context)
  chat(1); chat(2); chat(3); chat(4)
  const createReadStream = fs.createReadStream
  context.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (path.basename(file) === `${id(2)}.jsonl`) archive(1)
    return createReadStream(file, ...args)
  })
  const snapshot = await createClaudeChatSnapshot({ claudeHome, limit: 2 })
  assert.deepEqual(snapshot.entries.map(entry => [entry.number, entry.id]), [[1, id(2)], [2, id(3)]])
})

test('the queued human prompt that reactivated an archive is preserved in the summary', async t => {
  const { claudeHome, chat, row, archive } = fixture(t)
  const sessionId = id(1)
  const queued = (prompt, extra = {}) => ({ type: 'attachment', sessionId, timestamp: AFTER, attachment: { type: 'queued_command', prompt, origin: { kind: 'human' }, ...extra } })
  chat(1, [row(sessionId), queued([{ type: 'text', text: 'Keep the latest correction' }, { type: 'thinking', text: 'omit reasoning' }]),
    queued('omit metadata', { isMeta: true }), queued('omit SDK prompt', { origin: { kind: 'sdk' } }),
    queued('omit shell command', { commandMode: 'bash' }), queued('<command-name>/omit</command-name>'),
    queued('<bash-input>omit</bash-input>'), queued('<command-message>omit</command-message>'),
    queued('<system-reminder>omit</system-reminder>'), { ...queued('omit SDK origin'), origin: { kind: 'sdk' } },
    queued([{ type: 'tool_result', content: 'omit result' }]), { ...queued('omit sidechain'), isSidechain: true }])
  archive(1)
  assert.deepEqual((await listClaudeChats({ claudeHome })).map(entry => entry.id), [sessionId])
  const source = await readClaudeChat({ claudeHome, sessionId })
  assert.equal(source.stats.userMessages, 2)
  assert.match(source.summary, /Keep the latest correction/)
  assert.doesNotMatch(source.summary, /omit/)
})

test('queued and regular copies count once while repeated user messages remain distinct', async t => {
  const { claudeHome, chat, row } = fixture(t)
  const sessionId = id(1), prompt = 'Continue with the saved settings'
  const queued = { type: 'attachment', sessionId, timestamp: AFTER, attachment: { type: 'queued_command', prompt, commandMode: 'prompt' } }
  const normal = row(sessionId, { timestamp: '2026-12-03T10:00:00Z', message: { content: prompt } })
  chat(1, [row(sessionId), queued, normal, { ...normal, timestamp: '2026-12-04T00:00:00Z' }])
  const source = await readClaudeChat({ claudeHome, sessionId })
  assert.equal(source.stats.userMessages, 3)
  assert.equal(source.summary.split(prompt).length - 1, 2)
})

test('archive reactivation follows host head/tail windows, not transcript mtime', async t => {
  const f = fixture(t)
  const pad = sessionId => f.row(sessionId, { type: 'assistant', message: { content: 'x'.repeat(70000) } })
  f.chat(1, [f.row(id(1)), pad(id(1)), f.row(id(1), { timestamp: AFTER }), pad(id(1))], AFTER)
  f.chat(2, [f.row(id(2)), pad(id(2)), f.row(id(2), { timestamp: AFTER })], BEFORE)
  f.archive(1); f.archive(2)
  assert.deepEqual((await listClaudeChats({ claudeHome: f.claudeHome })).map(value => value.id), [id(2)])
})

test('VS Code hiddenSessionIds are honored independently of native reactivation, read-only', async t => {
  const f = fixture(t)
  f.chat(1, [f.row(id(1), { timestamp: AFTER })]); f.archive(1)
  f.chat(2); f.chat(3)
  const database = f.database({ hiddenSessionIds: [id(1).toUpperCase(), id(2), 'remote-only-identifier'], sessionUnarchivedAt: { [id(3)]: Date.now() } })
  const before = fs.readFileSync(database)
  const chats = await listClaudeChats({ claudeHome: f.claudeHome, vscodeStoragePaths: [database], limit: 1 })
  assert.deepEqual(chats.map(value => value.id), [id(3)])
  assert.deepEqual(fs.readFileSync(database), before)
})

test('VS Code archive state stored as a UTF-8 SQLite BLOB is honored', async t => {
  const { claudeHome, chat, database } = fixture(t)
  chat(1); chat(2)
  const file = database(Buffer.from(JSON.stringify({ hiddenSessionIds: [id(1)], title: '本地聊天' })))
  const chats = await listClaudeChats({ claudeHome, vscodeStoragePaths: [file] })
  assert.deepEqual(chats.map(entry => entry.id), [id(2)])
})

test('explicit archive IDs and storage paths are validated, and broken existing databases fail visibly', async t => {
  const f = fixture(t); f.chat(1); f.chat(2)
  assert.deepEqual((await listClaudeChats({ claudeHome: f.claudeHome, archivedSessionIds: new Set([id(1)]) })).map(value => value.id), [id(2)])
  for (const options of [{ limit: 0 }, { limit: NaN }, { excludeSessionId: '..' }, { archivedSessionIds: ['bad'] }, { vscodeStoragePaths: ['relative'] }]) {
    await assert.rejects(listClaudeChats({ claudeHome: f.claudeHome, ...options }))
  }
  const database = f.database('{')
  await assert.rejects(listClaudeChats({ claudeHome: f.claudeHome, vscodeStoragePaths: [database] }), /无法确认 VS Code/)
  assert.equal((await listClaudeChats({ claudeHome: f.claudeHome, vscodeStoragePaths: [path.join(f.root, 'missing.vscdb')] })).length, 2)
})

test('alternate Claude homes do not implicitly inspect the real VS Code database', async t => {
  const f = fixture(t); f.chat(1)
  const prior = process.env.VSCODE_PORTABLE
  const storage = path.join(f.root, 'portable', 'user-data', 'User', 'globalStorage')
  fs.mkdirSync(storage, { recursive: true }); fs.writeFileSync(path.join(storage, 'state.vscdb'), 'broken database')
  process.env.VSCODE_PORTABLE = path.join(f.root, 'portable')
  t.after(() => { if (prior === undefined) delete process.env.VSCODE_PORTABLE; else process.env.VSCODE_PORTABLE = prior })
  assert.equal((await listClaudeChats({ claudeHome: f.claudeHome })).length, 1)
})

test('aliases of the configured Claude home still honor VS Code hidden chats', async context => {
  const { root, claudeHome, chat, database } = fixture(context)
  const alias = path.join(root, 'alias')
  try { fs.symlinkSync(claudeHome, alias, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { context.skip('symlinks unavailable'); return } throw error }
  context.mock.method(os, 'homedir', () => root)
  for (const [name, value] of Object.entries({ CLAUDE_CONFIG_DIR: claudeHome, VSCODE_PORTABLE: root, APPDATA: root, XDG_CONFIG_HOME: root })) {
    const prior = process.env[name]
    process.env[name] = value
    context.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior })
  }
  chat(1); chat(2)
  const storage = path.join(root, 'user-data', 'User', 'globalStorage')
  fs.mkdirSync(storage, { recursive: true })
  fs.copyFileSync(database({ hiddenSessionIds: [id(1)] }), path.join(storage, 'state.vscdb'))
  const chats = await listClaudeChats({ claudeHome: alias })
  assert.deepEqual(chats.map(chat => chat.id), [id(2)])
  await assert.rejects(readClaudeChat({ claudeHome: alias, sessionId: id(1), activeOnly: true }), /missing or archived/)
  assert.equal((await readClaudeChat({ claudeHome: alias, sessionId: id(1) })).id, id(1))
})

test('ambiguous IDs cannot be selected and current-chat exclusion is opt-in', async t => {
  const f = fixture(t); f.chat(1); f.chat(2); f.chat(3)
  const duplicate = path.join(f.claudeHome, 'projects', 'duplicate'); fs.mkdirSync(duplicate)
  fs.copyFileSync(path.join(f.project, `${id(1)}.jsonl`), path.join(duplicate, `${id(1)}.jsonl`))
  assert.deepEqual((await listClaudeChats({ claudeHome: f.claudeHome })).map(value => value.id), [id(2), id(3)])
  assert.deepEqual((await listClaudeChats({ claudeHome: f.claudeHome, excludeSessionId: id(2).toUpperCase() })).map(value => value.id), [id(3)])
})

test('number snapshots preserve displayed identities across later directory changes', async t => {
  const f = fixture(t); f.chat(2); f.chat(3)
  const snapshot = await createClaudeChatSnapshot({ claudeHome: f.claudeHome })
  assert.equal(snapshot.version, 1); assert.ok(Number.isFinite(Date.parse(snapshot.createdAt)))
  assert.deepEqual(snapshot.entries.map(value => [value.number, value.id]), [[1, id(2)], [2, id(3)]])
  f.chat(1, undefined, AFTER)
  assert.equal(resolveClaudeChatSelection(snapshot, '1').id, id(2))
  assert.equal(resolveClaudeChatSelection(JSON.parse(JSON.stringify(snapshot)), id(3).toUpperCase()).number, 2)
  assert.equal((await createClaudeChatSnapshot({ claudeHome: f.claudeHome })).entries[0].id, id(1))
  for (const selection of ['0', '-1', '01', '1.2', '999', '9007199254740993', id(1), 'recent', null]) assert.throws(() => resolveClaudeChatSelection(snapshot, selection), /请选择/)
  assert.throws(() => resolveClaudeChatSelection({ ...snapshot, entries: [snapshot.entries[1]] }, '1'), /快照无效/)
  assert.throws(() => resolveClaudeChatSelection({ ...snapshot, entries: [snapshot.entries[0], { ...snapshot.entries[0], number: 2 }] }, '1'), /快照无效/)
})

test('linked archive metadata cannot hide an unrelated verified local transcript', async t => {
  const f = fixture(t); f.chat(1)
  const foreign = path.join(f.root, 'foreign'); fs.mkdirSync(foreign)
  fs.writeFileSync(path.join(foreign, 'archived.json'), JSON.stringify({ archived: true, at: ARCHIVED }))
  try { fs.symlinkSync(foreign, path.join(f.project, id(1)), process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('symlinks unavailable'); return } throw error }
  assert.equal((await listClaudeChats({ claudeHome: f.claudeHome })).length, 1)
})
