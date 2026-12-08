import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HandoffHub } from '../adapters/dsh/index.mjs'

function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recovery-'))
  t.after(() => fs.rmSync(root,{recursive:true,force:true}))
  const calls = []
  const source = {id:'source',header:{cwd:root},snapshotEvents:()=>[],deriveMessages:()=>[]}
  const sessions = new Map([[source.id,source]])
  const agents = new Map([[source.id,{
    cancel:()=>calls.push('cancel'),
    whenIdle:options.whenIdle ?? (async()=>{calls.push('idle')}),
    followup:()=>{throw new Error('Source model must never receive a request')},
  }]])
  const ctx = {
    agents:{get:id=>agents.get(id),create:async ({sessionId})=>{
      calls.push('create')
      if(options.failCreate)throw new Error('creation response lost')
      const session={id:sessionId,header:{cwd:root},snapshotEvents:()=>[]}
      const agent={session,followup:message=>calls.push({prompt:message.content[0].text})}
      sessions.set(sessionId,session);agents.set(sessionId,agent)
      return {agent}
    }},
    sessions:{get:id=>sessions.get(id)},
  }
  const hub=new HandoffHub(ctx,{recoveryTimeoutMs:options.timeoutMs??100})
  hub.dir=root;hub.stateFile=path.join(root,'state.json')
  return {hub,source,calls,root}
}

test('manual recovery saves locally, stops the old run, and creates exactly one receiving session',async t=>{
  const {hub,source,calls}=setup(t)
  const result=await hub.action('recover',source,{note:'Continue export bug'})
  assert.equal(result.ok,true);assert.equal(result.phase,'prompted')
  assert.ok(fs.existsSync(result.summaryPath));assert.match(fs.readFileSync(result.summaryPath,'utf8'),/Continue export bug/)
  assert.deepEqual(calls.slice(0,3),['cancel','idle','create'])
  assert.equal(typeof calls[3].prompt,'string')
  const repeated=await hub.action('recover',source)
  assert.equal(repeated.targetSessionId,result.targetSessionId)
  assert.equal(calls.filter(x=>x==='create').length,1)
})

test('a source that cannot stop times out without creating a receiving session',async t=>{
  const {hub,source,calls}=setup(t,{whenIdle:()=>new Promise(()=>{}),timeoutMs:15})
  const result=await hub.action('recover',source)
  assert.equal(result.ok,false);assert.equal(result.phase,'failed')
  assert.match(result.error,/旧会话尚未停止/)
  assert.ok(fs.existsSync(result.summaryPath));assert.equal(calls.includes('create'),false)
})

test('concurrent recovery clicks reuse the in-flight request',async t=>{
  let finish
  const idle=new Promise(resolve=>{finish=resolve})
  const {hub,source,calls}=setup(t,{whenIdle:()=>idle})
  const first=hub.action('recover',source)
  const second=await hub.action('recover',source)
  assert.equal(second.queued,true)
  finish();await first
  assert.equal(calls.filter(x=>x==='create').length,1)
})

test('unsaved local summary prevents stopping the old run or creating a target',async t=>{
  const {hub,source,calls}=setup(t)
  hub.writeSummary=()=>{throw new Error('disk full')}
  const result=await hub.action('recover',source)
  assert.equal(result.ok,false);assert.match(result.error,/disk full/)
  assert.deepEqual(calls,[])
})

test('unknown creation result retains the reserved target and never retries',async t=>{
  const {hub,source,calls}=setup(t,{failCreate:true})
  const result=await hub.action('recover',source)
  assert.equal(result.ok,false);assert.ok(result.targetSessionId)
  const repeated=await hub.action('recover',source)
  assert.equal(repeated.targetSessionId,result.targetSessionId)
  assert.equal(calls.filter(x=>x==='create').length,1)
})

test('save-only never stops or launches, including after restart and later turn events',async t=>{
  const {hub,source,calls}=setup(t)
  source.deriveMessages=()=>[{role:'user',content:'ORIGINAL TASK'},{role:'assistant',content:'Implemented export'},{role:'user',content:'LATEST CORRECTION'}]
  const result=await hub.action('save',source,{note:'save note'})
  assert.equal(result.phase,'saved');assert.deepEqual(calls,[])
  assert.match(fs.readFileSync(result.summaryPath,'utf8'),/ORIGINAL TASK/)
  assert.match(fs.readFileSync(result.summaryPath,'utf8'),/LATEST CORRECTION/)
  hub.records.clear();hub.loadState();await hub.resumePendingRecords()
  await hub.deliverWhenIdle(source)
  assert.deepEqual(calls,[])
  const recovered=await hub.action('recover',source)
  assert.equal(recovered.phase,'prompted');assert.equal(calls.filter(x=>x==='create').length,1)
})

test('final source events after cancellation enter the receiving summary',async t=>{
  let completed=false
  const {hub,source,calls}=setup(t,{whenIdle:async()=>{completed=true}})
  source.deriveMessages=()=>[{role:'user',content:'FIRST GOAL'},...(completed?[{role:'assistant',content:'FINAL TOOL RESULT AFTER CANCEL'}]:[])]
  const result=await hub.action('recover',source)
  const prompt=calls.find(x=>typeof x==='object').prompt
  assert.equal(result.ok,true);assert.match(prompt,/FINAL TOOL RESULT AFTER CANCEL/);assert.match(prompt,/FIRST GOAL/)
})

test('saving after a successful handoff preserves its destination and never enables a duplicate',async t=>{
  const {hub,source,calls}=setup(t)
  const first=await hub.action('recover',source)
  await hub.action('save',source,{note:'updated snapshot'})
  const next=await hub.action('recover',source)
  assert.equal(next.targetSessionId,first.targetSessionId);assert.equal(calls.filter(x=>x==='create').length,1)
})

test('local fallback refuses to launch when the summary cannot be saved',async t=>{
  const {hub,source,calls}=setup(t)
  hub.writeSummary=()=>{throw new Error('disk full')}
  await hub.limitFallback(source,hub.scan(source),'manual',true)
  assert.deepEqual(calls,[]);assert.equal(hub.render(source,hub.scan(source)).phase,'failed')
})

test('DSH word commands expose recover and save without asking the source model',t=>{
  const {hub}=setup(t)
  assert.deepEqual(hub.parseCommandInput('recover continue export'),{action:'recover',note:'continue export'})
  assert.deepEqual(hub.parseCommandInput('save keep progress'),{action:'save',note:'keep progress'})
})

test('DSH compaction cannot discard the earliest user goal or latest saved compact summary',async t=>{
  const {hub,source}=setup(t)
  source.snapshotEvents=()=>[
    {type:'user/message',data:{role:'user',content:[{type:'text',text:'ORIGINAL GOAL BEFORE COMPACTION'}]}},
    {type:'compaction/summary',data:{summary:[{type:'text',text:'EXISTING COMPACTION DECISIONS'}]}},
  ]
  source.deriveMessages=()=>[{role:'user',content:'LATEST USER CORRECTION'}]
  const result=await hub.action('save',source)
  const summary=fs.readFileSync(result.summaryPath,'utf8')
  assert.match(summary,/ORIGINAL GOAL BEFORE COMPACTION/);assert.match(summary,/EXISTING COMPACTION DECISIONS/);assert.match(summary,/LATEST USER CORRECTION/)
})

test('a late local fallback cannot replace a completed destination', async t => {
  const { hub, source, calls } = setup(t)
  const first = await hub.action('recover', source)
  await hub.limitFallback(source, hub.scan(source), 'late upstream error', true)
  assert.equal(hub.records.get(source.id).targetSessionId, first.targetSessionId)
  assert.equal(hub.records.get(source.id).phase, 'prompted')
  assert.equal(calls.filter(x => x === 'create').length, 1)
})

test('an uncertain destination survives local and prepare commands', async t => {
  const { hub, source, calls } = setup(t, { failCreate: true })
  const first = await hub.action('recover', source)
  await hub.action('local', source)
  await hub.action('prepare', source, { summary: 'A new summary must not reset delivery identity.' })
  assert.equal(hub.records.get(source.id).targetSessionId, first.targetSessionId)
  assert.equal(hub.records.get(source.id).phase, 'failed')
  assert.equal(calls.filter(x => x === 'create').length, 1)
})

test('saved receipts above one megabyte survive restart with their destination guards', t => {
  const { hub } = setup(t)
  for (let i = 0; i < 25; i++) hub.records.set(`source-${i}`, {
    sessionId: `source-${i}`, phase: 'prompted', targetSessionId: `target-${i}`,
    summary: '中'.repeat(20000),
  })
  hub.persist()
  assert.ok(fs.statSync(hub.stateFile).size > 1_000_000)
  hub.records.clear()
  hub.loadState()
  assert.equal(hub.records.size, 25)
  assert.equal(hub.records.get('source-24').targetSessionId, 'target-24')
})

test('full live record capacity prunes only terminal records without destinations', t => {
  const { hub } = setup(t)
  hub.limits = { ...hub.limits, maxRecords: 2 }
  hub.records.set('live-1', { sessionId: 'live-1', phase: 'saved' })
  hub.records.set('live-2', { sessionId: 'live-2', phase: 'saved' })
  hub.records.set('old', { sessionId: 'old', phase: 'failed', targetSessionId: null })
  hub.persist()
  const saved = JSON.parse(fs.readFileSync(hub.stateFile, 'utf8'))
  assert.deepEqual(saved.records.map(x => x.sessionId), ['live-1', 'live-2'])
})

test('local summary redacts credentials included in host error messages', async t => {
  const { hub, source } = setup(t)
  const secret = 'sk-0123456789abcdefghijklmnop'
  source.snapshotEvents = () => [{
    type: 'turn/end', data: { reason: { kind: 'error', error: { message: `Request rejected for ${secret}` } } },
  }]
  const result = await hub.action('save', source)
  const summary = fs.readFileSync(result.summaryPath, 'utf8')
  assert.equal(summary.includes(secret), false)
  assert.match(summary, /已隐藏密钥/)
})


test('record pruning preserves uncertain destinations across restart and blocks a second creation', async t => {
  const { hub, source, calls } = setup(t, { failCreate: true })
  hub.limits = { ...hub.limits, maxRecords: 1 }
  const first = await hub.action('recover', source)
  assert.equal(first.phase, 'failed')
  assert.ok(first.targetSessionId)
  hub.records.set('saved-work', { sessionId: 'saved-work', phase: 'saved' })
  hub.persist()
  hub.records.clear()
  hub.loadState()
  assert.equal(hub.records.get(source.id)?.targetSessionId, first.targetSessionId)
  assert.equal(hub.records.get('saved-work')?.phase, 'saved')
  const repeated = await hub.action('recover', source)
  assert.equal(repeated.targetSessionId, first.targetSessionId)
  assert.equal(repeated.phase, 'failed')
  assert.equal(calls.filter(x => x === 'create').length, 1)
})


test('completed destinations survive pruning and restart without recreating the source handoff', async t => {
  const { hub, source, calls } = setup(t)
  hub.limits = { ...hub.limits, maxRecords: 1 }
  const first = await hub.action('recover', source)
  assert.equal(first.phase, 'prompted')
  hub.records.set('saved-work', { sessionId: 'saved-work', phase: 'saved' })
  hub.persist()
  hub.records.clear()
  hub.loadState()
  const repeated = await hub.action('recover', source)
  assert.equal(repeated.targetSessionId, first.targetSessionId)
  assert.equal(repeated.phase, 'prompted')
  assert.equal(calls.filter(x => x === 'create').length, 1)
})


test('state writes above 32 MiB fail without replacing durable destination guards', async t => {
  const { hub, source } = setup(t, { failCreate: true })
  const first = await hub.action('recover', source)
  const previous = fs.readFileSync(hub.stateFile)
  hub.records.set('oversized-live', { sessionId: 'oversized-live', phase: 'saved', summary: 'x'.repeat(32 * 1024 * 1024) })
  assert.throws(() => hub.persist(), /exceed its reload limit/)
  assert.deepEqual(fs.readFileSync(hub.stateFile), previous)
  hub.records.clear()
  hub.loadState()
  assert.equal(hub.records.get(source.id)?.targetSessionId, first.targetSessionId)
  assert.equal(hub.records.has('oversized-live'), false)
})
