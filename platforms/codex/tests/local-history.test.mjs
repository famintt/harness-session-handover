import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { listLocalChats, readLocalChat } from '../shared/local-history.mjs'

const CHAT = '01a2500c-11e7-7441-9ebe-6bd97601c345'
const OTHER = '01a2500c-2222-7441-9ebe-6bd97601c345'
function setup(t, rows = [], { archived = false, metadataId = CHAT } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-history-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const directory = path.join(root, archived ? 'archived_sessions' : 'sessions', '2026', '12', '07')
  fs.mkdirSync(directory, { recursive: true })
  const log = path.join(directory, `rollout-2026-12-07T10-28-18-${CHAT}.jsonl`)
  const meta = { type: 'session_meta', payload: { id: metadataId, cwd: root } }
  fs.writeFileSync(log, [meta, ...rows].map(item => JSON.stringify(item)).join('\n') + '\n')
  fs.writeFileSync(path.join(root, 'session_index.jsonl'), JSON.stringify({ id: CHAT, thread_name: '交接测试', updated_at: '2026-12-07T10:30:00Z' }) + '\n')
  return { root, log }
}
const message = (role, text, timestamp = '2026-12-07T10:30:00Z') => ({ type: 'response_item', timestamp, payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } })
const event = (type, message) => ({ type: 'event_msg', payload: { type, message } })

test('extracts first objective and latest correction from a verified current chat', async t => {
  const { root, log } = setup(t, [message('user', 'Make a recovery button'), message('assistant', 'Added command workflow'), message('user', 'Correction: a real sidebar button, no old model request')])
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.equal(result.id, CHAT)
  assert.equal(result.cwd, root)
  // The reader returns a canonical path; Windows temp roots may use 8.3 aliases.
  assert.equal(result.logPath, await fs.promises.realpath(log))
  assert.match(result.summary, /Make a recovery button/)
  assert.match(result.summary, /Correction: a real sidebar button/)
  assert.match(result.summary, /无需旧模型响应/)
  assert.deepEqual(result.stats, { userMessages: 2, assistantMessages: 1, toolCalls: 0, contextPercent: null })
})

test('uses response messages once when event messages mirror them', async t => {
  const { root } = setup(t, [message('user', 'hello'), event('user_message', 'hello'), message('assistant', 'done'), event('agent_message', 'done')])
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.equal(result.stats.userMessages, 1)
  assert.equal(result.stats.assistantMessages, 1)
})

test('mixed logs keep unpaired events, pair mirrors once and retain repeated turns', async t => {
  const { root } = setup(t, [
    event('user_message', 'Original task'),
    message('assistant', 'First step'), event('agent_message', 'First step'),
    event('user_message', 'continue'), message('user', 'continue'),
    event('agent_message', 'Second step'),
    message('user', 'continue'), event('user_message', 'continue'),
    event('agent_message', 'Unfinished work'), event('user_message', 'Wait for my approval'),
  ])
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.equal(result.stats.userMessages, 4)
  assert.equal(result.stats.assistantMessages, 3)
  assert.match(result.summary, /最早可用的用户目标\nOriginal task/)
  assert.match(result.summary, /Wait for my approval/)
  assert.match(result.summary, /Unfinished work/)
})

test('mixed logs exclude analysis messages from events and replacement history', async t => {
  const { root } = setup(t, [
    message('user', 'Task'), message('assistant', 'Progress'),
    { type: 'event_msg', payload: { type: 'agent_message', phase: 'analysis', message: 'Hidden event' } },
    { type: 'compacted', payload: { replacement_history: [null, { ...message('assistant', 'Hidden replacement').payload, phase: 'analysis' }, message('assistant', 'Saved milestone').payload] } },
  ])
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.doesNotMatch(result.summary, /Hidden/)
  assert.match(result.summary, /Saved milestone/)
})

test('workspace context alongside user text does not turn a mirror into another request', async t => {
  const request = message('user', 'Continue the tests')
  request.payload.content.unshift({ type: 'input_text', text: '<environment_context>workspace details</environment_context>' })
  const { root } = setup(t, [request, event('user_message', 'Continue the tests')])
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.equal(result.stats.userMessages, 1)
  assert.doesNotMatch(result.summary, /workspace details/)
  assert.match(result.summary, /Continue the tests/)
})

test('block indentation survives mirror matching, and new turns reset the match', async t => {
  const request = message('user', 'if ready:')
  request.payload.content.push({ type: 'input_text', text: '    run()' })
  const { root } = setup(t, [request, event('user_message', 'if ready:\n    run()'),
    event('user_message', 'Continue'), event('task_started'), message('user', 'Continue')])
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.match(result.summary, /最早可用的用户目标\nif ready:\n    run\(\)/)
  assert.equal(result.stats.userMessages, 3)
  assert.equal(result.summary.split('Continue').length - 1, 2)
})

test('falls back to event messages and reads archived logs', async t => {
  const { root } = setup(t, [event('user_message', 'Need a report'), event('agent_message', 'Drafted report')], { archived: true })
  assert.deepEqual(await listLocalChats({ codexHome: root }), [])
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.match(result.summary, /Need a report/)
  assert.equal(result.stats.userMessages, 1)
})

test('log headers also exclude archived and background sources without a database', async context => {
  const { root, log } = setup(context)
  const writeHeader = metadata => fs.writeFileSync(log, JSON.stringify({ type: 'session_meta', payload: { id: CHAT, cwd: root, ...metadata } }) + '\n')
  for (const metadata of [
    { source: { subagent: { thread_spawn: { parent_thread_id: OTHER } } } },
    { source: 'exec' }, { thread_source: 'subagent' }, { source: { subagent: { other: 'guardian_review' } } },
    { archived: true }, { archived_at: 1796086800 },
  ]) {
    writeHeader(metadata)
    assert.deepEqual(await listLocalChats({ codexHome: root }), [])
    await assert.rejects(readLocalChat({ codexHome: root, threadId: CHAT, activeOnly: true }), /archived|unavailable/)
  }
  writeHeader({ source: 'vscode', thread_source: 'mcp_app_follow_up', forked_from_id: OTHER })
  assert.deepEqual((await listLocalChats({ codexHome: root })).map(chat => chat.id), [CHAT])
})

test('ignores malformed tail and oversized lines while retaining later valid progress', async t => {
  const { root, log } = setup(t, [message('user', 'Original task')])
  fs.appendFileSync(log, JSON.stringify(message('assistant', 'x'.repeat(2 * 1024 * 1024 + 50))) + '\n')
  fs.appendFileSync(log, JSON.stringify(message('user', 'Latest required fix')) + '\n{"incomplete":')
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.match(result.summary, /Latest required fix/)
  assert.ok(result.warnings.some(x => x.includes('不完整')))
  assert.ok(result.warnings.some(x => x.includes('2 MiB')))
})

test('limits total summary, retains recent corrections, and includes compacted state', async t => {
  const rows = [message('user', 'Initial objective')]
  for (let i = 0; i < 25; i++) rows.push(message(i % 2 ? 'assistant' : 'user', `${i} ${'Long details '.repeat(3000)}`))
  rows.push({ type: 'compacted', payload: { message: 'Previously verified milestone' } }, message('user', 'LATEST: only add the sidebar button'))
  const { root } = setup(t, rows)
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.ok(result.summary.length <= 20000)
  assert.match(result.summary, /Initial objective/)
  assert.match(result.summary, /LATEST: only add the sidebar button/)
  assert.match(result.summary, /Previously verified milestone/)
})

test('excludes reasoning, host environment metadata, raw arguments and common credential formats', async t => {
  const { root } = setup(t, [message('user', '<environment_context>host metadata</environment_context>'), message('user', 'Real objective'),
    { type: 'response_item', payload: { type: 'reasoning', summary: 'private reasoning' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', channel: 'analysis', content: [{ type: 'output_text', text: 'hidden analysis' }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'test_tool', call_id: 'a', arguments: 'raw tool secrets' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'a', output: 'passed; api_key="example-secret-value"; Bearer abcdefghijklmnop' } },
    message('assistant', 'sk-abcdefghijklmnopqrstuv passed'),
  ])
  fs.writeFileSync(path.join(root, 'auth.json'), 'AUTH_DO_NOT_READ')
  fs.writeFileSync(path.join(root, 'config.toml'), 'CONFIG_DO_NOT_READ')
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.doesNotMatch(result.summary, /host metadata|private reasoning|hidden analysis|raw tool secrets|example-secret-value|abcdefghijklmnop|AUTH_DO_NOT_READ|CONFIG_DO_NOT_READ/)
  assert.match(result.summary, /Real objective/)
  assert.equal(result.stats.toolCalls, 1)
})

test('uses last input token usage rather than accumulated totals for context percentage', async t => {
  const { root } = setup(t, [{ type: 'event_msg', timestamp: '2026-12-07T10:20:00Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 9000000 }, last_token_usage: { input_tokens: 250 }, model_context_window: 1000 } } }])
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.equal(result.stats.contextPercent, 25)
  assert.ok(result.warnings.some(x => x.includes('不是实时读数')))
})

test('rejects ID traversal and metadata mismatch rather than selecting another chat', async t => {
  const { root } = setup(t, [message('user', 'wrong chat')], { metadataId: OTHER })
  await assert.rejects(readLocalChat({ codexHome: root, threadId: '../auth' }), /valid local chat ID/)
  await assert.rejects(readLocalChat({ codexHome: root, threadId: CHAT }), /does not match/)
  await assert.rejects(readLocalChat({ codexHome: root, threadId: OTHER }), /No local log/)
})

test('listing deduplicates index updates and sorts titles by most recent update', async t => {
  const { root } = setup(t)
  fs.writeFileSync(path.join(root, 'sessions', `${OTHER}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: OTHER, cwd: root } }) + '\n')
  fs.appendFileSync(path.join(root, 'session_index.jsonl'), [
    { id: OTHER, thread_name: 'Other', updated_at: '2026-12-07T10:31:00Z' },
    { id: CHAT, thread_name: 'Updated title', updated_at: '2026-12-07T10:32:00Z' },
    { id: '../auth', thread_name: 'bad', updated_at: '2026-12-07' },
  ].map(x => JSON.stringify(x)).join('\n') + '\n{"partial":')
  const result = await listLocalChats({ codexHome: root, limit: 2 })
  assert.deepEqual(result.map(x => x.id), [CHAT, OTHER])
  assert.equal(result[0].title, 'Updated title')
  await assert.rejects(listLocalChats({ codexHome: root, limit: 1000 }), /limit/)
})

test('picker excludes archived and missing logs before applying its limit despite stale index updates', async t => {
  const { root, log } = setup(t)
  const missing = '01a2500c-3333-7441-9ebe-6bd97601c345'
  const archivedDir = path.join(root, 'archived_sessions', '2026', '12', '08')
  fs.mkdirSync(archivedDir, { recursive: true })
  const archivedLog = path.join(archivedDir, `rollout-2026-12-08-${OTHER.toUpperCase()}.jsonl`)
  fs.writeFileSync(archivedLog, JSON.stringify({ type: 'session_meta', payload: { id: OTHER, cwd: root } }) + '\n')
  fs.appendFileSync(path.join(root, 'session_index.jsonl'), [
    { id: OTHER, thread_name: 'An ordinary title', updated_at: '2026-12-08T10:31:00Z' },
    { id: missing, thread_name: 'No local record', updated_at: '2026-12-08T10:32:00Z' },
    { id: CHAT, thread_name: 'Archived is just part of this active title', updated_at: '2026-12-07T10:32:00Z' },
    { id: OTHER.toUpperCase(), thread_name: 'Later rename of archived chat', updated_at: '2026-12-08T11:00:00Z' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n')
  const before = fs.readFileSync(archivedLog, 'utf8')
  const result = await listLocalChats({ codexHome: root, limit: 1 })
  assert.deepEqual(result.map(row => row.id), [CHAT])
  assert.equal(result[0].title, 'Archived is just part of this active title')
  assert.equal(fs.readFileSync(archivedLog, 'utf8'), before)
  assert.ok(fs.existsSync(log))
  assert.equal((await readLocalChat({ codexHome: root, threadId: OTHER })).id, OTHER)
})

test('duplicate log identities stay hidden while archived and reappear after unarchiving', async t => {
  const { root, log } = setup(t)
  const archivedDir = path.join(root, 'archived_sessions')
  fs.mkdirSync(archivedDir)
  const archivedLog = path.join(archivedDir, `${CHAT.toUpperCase()}.jsonl`)
  fs.copyFileSync(log, archivedLog)
  // A newer active copy does not override an archived copy by timestamp.
  fs.utimesSync(log, new Date('2030-01-01'), new Date('2030-01-01'))
  assert.deepEqual(await listLocalChats({ codexHome: root }), [])
  fs.unlinkSync(log)
  assert.deepEqual(await listLocalChats({ codexHome: root }), [])
  fs.renameSync(archivedLog, log)
  assert.deepEqual((await listLocalChats({ codexHome: root })).map(row => row.id), [CHAT])
})

test('repeated user requests separated by assistant messages remain counted', async t => {
  const { root } = setup(t, [message('user', 'continue'), message('assistant', 'step 1'), message('user', 'continue')])
  const result = await readLocalChat({ codexHome: root, threadId: CHAT })
  assert.equal(result.stats.userMessages, 2)
})
