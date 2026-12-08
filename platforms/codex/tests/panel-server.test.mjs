import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createPanelService } from '../shared/panel-service.mjs'
import { createRpcHandler } from '../bin/panel-server.mjs'

const source = '11111111-1111-4111-8111-111111111111'
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-panel-server-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const codexHome = path.join(root, 'codex')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(path.join(codexHome, 'sessions'), {recursive:true})
  fs.writeFileSync(path.join(codexHome, 'session_index.jsonl'), JSON.stringify({id:source,thread_name:'按钮验收',updated_at:'2026-12-07T10:00:00Z'})+'\n')
  const rows = [
    {type:'session_meta',payload:{id:source,cwd:root}},
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'修复导出功能，保留原数据。'}]}},
    {type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'已定位问题，下一步验证修复。'}]}},
  ]
  fs.writeFileSync(path.join(codexHome,'sessions',`${source}.jsonl`),rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  const service = createPanelService({codexHome,stateDir})
  return {root,codexHome,stateDir,service,handle:createRpcHandler({service})}
}
const request = (method,params={},id=1) => ({jsonrpc:'2.0',id,method,params})

test('native metadata identifies source; global entry requires explicit selection',async t=>{
  const {service}=fixture(t)
  assert.equal((await service.status({}, {threadId:source})).source.id,source)
  assert.equal((await service.status({globalView:true},{threadId:source})).source,null)
  assert.equal((await service.status({globalView:true,sourceThreadId:source},{threadId:'wrong'})).source.id,source)
  assert.equal((await service.status({}, {threadId:'no-local-log'})).source,null)
})
test('panel picker hides archived index entries while explicit archived source recovery remains available',async t=>{
  const {service,codexHome,root}=fixture(t)
  const archived='22222222-2222-4222-8222-222222222222'
  const archivedDir=path.join(codexHome,'archived_sessions')
  fs.mkdirSync(archivedDir)
  fs.writeFileSync(path.join(archivedDir,`${archived}.jsonl`),[
    {type:'session_meta',payload:{id:archived,cwd:root}},
    {type:'event_msg',payload:{type:'user_message',message:'A saved archived task'}},
  ].map(row=>JSON.stringify(row)).join('\n')+'\n')
  fs.appendFileSync(path.join(codexHome,'session_index.jsonl'),JSON.stringify({id:archived,thread_name:'Archived task',updated_at:'2026-12-08T10:00:00Z'})+'\n')
  const status=await service.status({globalView:true})
  assert.deepEqual(status.chats.map(chat=>chat.id),[source])
  const explicit=await service.status({globalView:true,sourceThreadId:archived})
  assert.equal(explicit.source.id,archived)
  assert.deepEqual(explicit.chats.map(chat=>chat.id),[source])
  const saved=await service.prepare({sourceThreadId:archived})
  assert.match(saved.summary,/A saved archived task/)
  assert.equal(saved.phase,'prepared')
})

test('fresh local extraction and maximum note fit durable limit',async t=>{
  const {service}=fixture(t)
  const record=await service.prepare({note:'备'.repeat(2000)},{threadId:source})
  assert.equal(record.source.id,source)
  assert.match(record.prompt,/保留原数据/)
  assert.match(record.summary,/本次交接备注/)
  assert.ok(record.summary.length<=20000)
  assert.equal(fs.readFileSync(record.summaryPath,'utf8'),record.summary)
})
test('multiple snapshots and concurrent services allow only one creation per source',async t=>{
  const {service,codexHome,stateDir}=fixture(t)
  const secondService=createPanelService({codexHome,stateDir})
  const first=await service.prepare({sourceThreadId:source})
  const second=await secondService.prepare({sourceThreadId:source})
  const claims=await Promise.all([service.claim({recordId:first.id}),secondService.claim({recordId:second.id})])
  assert.equal(claims.filter(result=>result.launchAllowed).length,1)
  const winner=claims.find(result=>result.launchAllowed).record
  await service.receipt({recordId:winner.id,outcome:'accepted'})
  const latest=await service.prepare({sourceThreadId:source,note:'仅保存最新进度'})
  const status=await service.status({sourceThreadId:source})
  assert.equal(status.latest.id,latest.id)
  assert.equal(status.attempt.id,winner.id)
  assert.equal(status.attempt.phase,'accepted')
  assert.equal((await service.claim({recordId:latest.id})).launchAllowed,false)
})
test('unknown creation result is held and accepted cannot be downgraded',async t=>{
  const {service}=fixture(t)
  const record=await service.prepare({sourceThreadId:source})
  await assert.rejects(service.receipt({recordId:record.id,outcome:'accepted'}),/尚未开始/)
  await service.claim({recordId:record.id})
  assert.equal((await service.receipt({recordId:record.id,outcome:'uncertain',error:'timeout'})).phase,'uncertain')
  assert.equal((await service.claim({recordId:record.id})).launchAllowed,false)
  await service.receipt({recordId:record.id,outcome:'accepted'})
  assert.equal((await service.receipt({recordId:record.id,outcome:'uncertain'})).phase,'accepted')
})
test('MCP advertises static entrypoints, app-only tools, and renders self-contained resource',async t=>{
  const {handle}=fixture(t)
  assert.equal((await handle(request('initialize',{protocolVersion:'2025-11-25'}))).result.protocolVersion,'2025-11-25')
  const tools=(await handle(request('tools/list'))).result.tools
  assert.ok(tools.every(tool=>tool._meta.ui.visibility.includes('app')))
  assert.deepEqual(tools.find(tool=>tool.name==='session_handoff_panel')._meta['openai/ui'].entrypoints,[{type:'thread'}])
  assert.deepEqual(tools.find(tool=>tool.name==='session_handoff_home')._meta['openai/ui'].entrypoints,[{type:'global'}])
  const resource=(await handle(request('resources/read',{uri:'ui://session-handoff/panel.html'}))).result.contents[0]
  assert.equal(resource.mimeType,'text/html;profile=mcp-app')
  assert.match(resource.text,/<script>/)
  assert.doesNotMatch(resource.text,/<!--APP_SCRIPT-->/)
  assert.match(resource.text,/交接并新开聊天/)
})
test('MCP invalid arguments and unavailable local source return visible errors',async t=>{
  const {handle}=fixture(t)
  assert.equal((await handle(request('tools/call',{name:'session_handoff_prepare',arguments:{}}))).result.isError,true)
  assert.equal((await handle(request('tools/call',{name:'session_handoff_status',arguments:{unrecognized:true}}))).result.isError,true)
  const result=await handle(request('tools/call',{name:'session_handoff_status',arguments:{},_meta:{threadId:source}}))
  assert.equal(result.result.structuredContent.source.id,source)
  assert.equal((await handle(request('invalid/method'))).error.code,-32601)
})
test('stdio protocol accepts real newline JSON requests without model calls',async t=>{
  const {codexHome,stateDir}=fixture(t)
  const executable=fileURLToPath(new URL('../bin/panel-server.mjs',import.meta.url))
  const child=spawn(process.execPath,[executable],{env:{...process.env,CODEX_HOME:codexHome,SESSION_HANDOFF_STATE_DIR:stateDir},stdio:['pipe','pipe','pipe'],windowsHide:true})
  let stdout='',stderr=''
  child.stdout.on('data',chunk=>stdout+=chunk)
  child.stderr.on('data',chunk=>stderr+=chunk)
  child.stdin.end([request('initialize',{protocolVersion:'2025-11-25'},1),request('tools/list',{},2),request('tools/call',{name:'session_handoff_status',arguments:{},_meta:{threadId:source}},3)].map(row=>JSON.stringify(row)).join('\n')+'\n')
  const code=await new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject)})
  assert.equal(code,0,stderr)
  const results=stdout.trim().split('\n').map(line=>JSON.parse(line))
  assert.equal(results.length,3)
  assert.equal(results.find(row=>row.id===3).result.structuredContent.source.id,source)
  assert.equal(stderr,'')
})
