import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import http from 'node:http'
import { listClaudeChats, readClaudeChat, readJsonLines } from '../shared/claude-history.mjs'
import { ClaudeRecovery, terminalLaunchSpec, vscodeDraft, vscodeLaunchSpec } from '../shared/claude-recovery.mjs'
import { runTerminal } from '../bin/claude-terminal.mjs'
import { startRecoveryServer, parseRecoveryArgs } from '../bin/claude-recover.mjs'
import { RecoveryText } from '../shared/recovery-text.mjs'

const ID='550e8400-e29b-41d4-a716-446655440000', OTHER='550e8400-e29b-41d4-a716-446655440001'
function setup(t, options={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'claude-recovery-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const claudeHome=path.join(root,'claude'), project=path.join(claudeHome,'projects','test'), stateDir=path.join(root,'state')
  fs.mkdirSync(project,{recursive:true})
  const file=path.join(project,ID+'.jsonl'), calls=[]
  const row=(type,content,extra={})=>({type,sessionId:ID,cwd:root,message:{role:type,content,...(type==='assistant'?{model:'test-model'}:{})},...extra})
  const initial=[row('user','Build the original export feature',{uuid:'u1',permissionMode:'plan'}),row('assistant',[{type:'thinking',thinking:'PRIVATE THINKING MUST NOT COPY'},{type:'text',text:'Export is implemented; retry the last failing check.'}],{uuid:'a1'}),row('user','Keep the existing design and continue the failing test.',{uuid:'u2'})]
  const write=rows=>fs.writeFileSync(file,rows.map(x=>JSON.stringify(x)).join('\r\n')+'\r\n')
  write(initial)
  const service=new ClaudeRecovery({claudeHome,stateDir,executable:process.execPath,launcher:async(...args)=>{calls.push(args);if(options.failLaunch)throw new Error('launch result lost')}})
  return {root,claudeHome,stateDir,project,file,row,write,initial,calls,service}
}
test('verified local history preserves the original goal, recent corrections, directory and model without reasoning',async t=>{
  const f=setup(t), before=fs.readFileSync(f.file)
  const source=await readClaudeChat({sessionId:ID,claudeHome:f.claudeHome,note:'Continue the export error'})
  assert.equal(source.cwd,f.root);assert.equal(source.model,'test-model');assert.equal(source.permissionMode,'plan')
  assert.match(source.summary,/original export feature/);assert.match(source.summary,/Keep the existing design/);assert.match(source.summary,/Continue the export error/)
  assert.doesNotMatch(source.summary,/PRIVATE THINKING/);assert.deepEqual(fs.readFileSync(f.file),before)
  const list=await listClaudeChats({claudeHome:f.claudeHome});assert.equal(list.length,1);assert.equal(list[0].id,ID)
})
test('bounded summaries retain first and latest messages, compact summary, useful tool results and redact common credentials',async t=>{
  const f=setup(t), rows=[...f.initial]
  for(let i=0;i<120;i++)rows.push(f.row('user','instruction '+i+' '+'x'.repeat(8000),{uuid:'u'+(i+10)}))
  rows.push(f.row('user','MOST RECENT CORRECTION',{uuid:'last'}),f.row('user','COMPACTED DECISIONS',{isCompactSummary:true}),f.row('user',[{type:'tool_result',content:'Tests failed at export.mjs:17; api_key=abcdef-secret-value'}]))
  rows.push(f.row('assistant','SIDECHAIN SECRET',{isSidechain:true}))
  f.write(rows)
  const got=await readClaudeChat({sessionId:ID,claudeHome:f.claudeHome})
  assert.ok(got.summary.length<=20000);assert.match(got.summary,/original export feature/);assert.match(got.summary,/MOST RECENT CORRECTION/);assert.match(got.summary,/COMPACTED DECISIONS/);assert.match(got.summary,/export.mjs:17/)
  assert.doesNotMatch(got.summary,/abcdef-secret-value|SIDECHAIN SECRET/)
})
test('missing, mismatched or ambiguous IDs never fall back to another chat',async t=>{
  const f=setup(t)
  await assert.rejects(readClaudeChat({sessionId:OTHER,claudeHome:f.claudeHome}),/找不到/)
  await assert.rejects(readClaudeChat({sessionId:'..',claudeHome:f.claudeHome}),/有效/)
  f.write([f.row('user','foreign',{sessionId:OTHER})])
  await assert.rejects(readClaudeChat({sessionId:ID,claudeHome:f.claudeHome}),/不一致/)
  f.write(f.initial);fs.mkdirSync(path.join(f.claudeHome,'projects','duplicate'))
  fs.copyFileSync(f.file,path.join(f.claudeHome,'projects','duplicate',ID+'.jsonl'))
  await assert.rejects(readClaudeChat({sessionId:ID,claudeHome:f.claudeHome}),/多个/)
})
test('malformed, oversized and partial UTF-8 lines are skipped with visible warnings',async t=>{
  const f=setup(t)
  fs.appendFileSync(f.file,'not-json\n'+JSON.stringify(f.row('user','x'.repeat(2*1024*1024)))+'\n'+JSON.stringify(f.row('user','Final valid instruction'))+'\n{"type":')
  const source=await readClaudeChat({sessionId:ID,claudeHome:f.claudeHome})
  assert.match(source.summary,/Final valid instruction/);assert.equal(source.warnings.length,2)
  const invalid=path.join(f.root,'invalid.jsonl');fs.writeFileSync(invalid,Buffer.from([0x7b,0x22,0x78,0x22,0x3a,0x22,0xff,0x22,0x7d]))
  let warnings=0;for await(const _ of readJsonLines(invalid,()=>warnings++))assert.fail('invalid UTF-8 accepted')
  assert.equal(warnings,1)
})
test('save-only persists a fresh snapshot without launching or reserving a target',async t=>{
  const f=setup(t), result=await f.service.save(ID,'operator note')
  assert.equal(result.launched,false);assert.equal(result.record.phase,'prepared');assert.ok(fs.existsSync(result.record.summaryPath));assert.match(result.record.summary,/operator note/);assert.equal(f.calls.length,0)
  assert.equal((await f.service.status(ID)).attempt,null)
})
test('multiline initial requests produce valid titles and synthetic error models never replace the real model',async t=>{
  const f=setup(t)
  f.initial[0].message.content='Original goal'+String.fromCharCode(10)+'multiple constraints'
  f.initial.push(f.row('assistant','request limit error',{message:{model:'<synthetic>',content:[{type:'text',text:'request limit error'}]}}))
  f.write(f.initial)
  const result=await f.service.recover(ID,{stopped:true})
  assert.equal(result.launched,true);assert.equal(result.record.route.model,'test-model')
  assert.equal(result.record.title,result.record.token)
  assert.match(result.record.title,/^handoff-[0-9a-f]{12}$/)
  assert.equal(result.record.prompt.split('\n')[0],result.record.token)
})
test('recover saves first and requires explicit confirmation that the source run stopped',async t=>{
  const f=setup(t), result=await f.service.recover(ID)
  assert.equal(result.needsStop,true);assert.ok(fs.existsSync(result.record.summaryPath));assert.equal(f.calls.length,0)
})
test('recovery rereads the latest log and reserves one fresh target with the original route',async t=>{
  const f=setup(t);await f.service.save(ID)
  fs.appendFileSync(f.file,JSON.stringify(f.row('user','AFTER PREVIOUS SNAPSHOT'))+'\n')
  const result=await f.service.recover(ID,{stopped:true,note:'new note'})
  assert.equal(result.launched,true);assert.equal(f.calls.length,1);assert.notEqual(result.record.targetSessionId,ID)
  assert.match(result.record.summary,/AFTER PREVIOUS SNAPSHOT/);assert.match(result.record.summary,/new note/)
  assert.deepEqual(result.record.route,{model:'test-model',permissionMode:'plan'})
})
test('concurrent clicks, service restart and later save-only snapshots cannot cause a second launch',async t=>{
  const f=setup(t)
  const results=await Promise.all([f.service.recover(ID,{stopped:true}),f.service.recover(ID,{stopped:true})])
  assert.equal(f.calls.length,1);assert.equal(results.filter(x=>x.duplicateBlocked).length,1)
  await f.service.save(ID,'new snapshot')
  const restarted=new ClaudeRecovery({claudeHome:f.claudeHome,stateDir:f.stateDir,executable:process.execPath,launcher:async()=>assert.fail('duplicate launch')})
  const result=await restarted.recover(ID,{stopped:true});assert.equal(result.duplicateBlocked,true);assert.equal(result.record.targetSessionId,results[0].record.targetSessionId)
})
test('unknown launch result retains target identity and blocks automatic retry',async t=>{
  const f=setup(t,{failLaunch:true}), first=await f.service.recover(ID,{stopped:true})
  assert.equal(first.uncertain,true);assert.equal(first.record.phase,'uncertain')
  const second=await f.service.recover(ID,{stopped:true})
  assert.equal(second.duplicateBlocked,true);assert.equal(second.record.targetSessionId,first.record.targetSessionId);assert.equal(f.calls.length,1)
})
test('state write failure prevents process launch',async t=>{
  const f=setup(t);f.service.store.write=()=>{throw new Error('disk full')}
  await assert.rejects(f.service.recover(ID,{stopped:true}),/disk full/);assert.equal(f.calls.length,0)
})
test('receiving terminal uses a fresh interactive session, original cwd, saved route and no shell',async t=>{
  const f=setup(t), result=await f.service.recover(ID,{stopped:true}), calls=[]
  const spawnImpl=(command,args,options)=>{calls.push({command,args,options});const child=new EventEmitter();setImmediate(()=>{child.emit('spawn');child.emit('exit',0)});return child}
  assert.equal(await runTerminal({stateDir:f.stateDir,recordId:result.record.id,spawnImpl,supportsName:()=>true}),0)
  assert.equal(calls[0].options.shell,false);assert.equal(calls[0].options.cwd,f.root);assert.equal(calls[0].options.stdio,'inherit')
  assert.equal(calls[0].args[calls[0].args.indexOf('--session-id')+1],result.record.targetSessionId)
  assert.equal(calls[0].args[calls[0].args.indexOf('--name')+1],result.record.token)
  assert.equal(calls[0].args.at(-1).split('\n')[0],result.record.token)
  assert.ok(!calls[0].args.includes('--resume')&&!calls[0].args.includes('--print'));assert.ok(calls[0].args.includes('plan'))
  assert.match(calls[0].args.at(-1),/交接文档/);assert.equal(f.service.store.read(result.record.id).phase,'accepted')
  await assert.rejects(runTerminal({stateDir:f.stateDir,recordId:result.record.id,spawnImpl}),/不能重复/);assert.equal(calls.length,1)
})
test('Windows launcher encodes paths and arguments as data without command substitution',()=>{
  const directory="C:/project with spaces/$()/O'Brien"
  const spec=terminalLaunchSpec({cwd:directory,id:ID},directory,{platform:'win32',node:directory+'/node.exe'})
  const outer=Buffer.from(spec.args.at(-1),'base64').toString('utf16le')
  assert.match(outer,/-WindowStyle Normal/)
  const encoded=outer.match(/'-EncodedCommand','([^']+)'/)[1],inner=Buffer.from(encoded,'base64').toString('utf16le')
  assert.ok(inner.includes("O''Brien"));assert.ok(inner.includes('$()'));assert.equal(spec.options.shell,false)
})
test('loopback panel requires a token and rejects foreign origins and host names',async t=>{
  const f=setup(t), {server,url,token}=await startRecoveryServer({service:f.service})
  t.after(()=>{server.closeAllConnections();server.close()})
  const base=url.split('/#')[0]
  assert.equal((await fetch(base+'/')).status,200)
  assert.equal((await fetch(base+'/api/list',{method:'POST'})).status,403)
  assert.equal((await fetch(base+'/api/list',{method:'POST',headers:{Authorization:'Bearer '+token,Origin:'https://foreign.invalid'}})).status,403)
  const rejectedHost=await new Promise((resolve,reject)=>{
    const request=http.request(base+'/api/list',{method:'POST',headers:{Authorization:'Bearer '+token,Host:'foreign.invalid'}},response=>{response.resume();resolve(response.statusCode)})
    request.once('error',reject);request.end()
  })
  assert.equal(rejectedHost,403)
  const res=await fetch(base+'/api/list',{method:'POST',headers:{Authorization:'Bearer '+token}})
  assert.equal(res.status,200);assert.equal((await res.json()).chats[0].id,ID)
})
test('panel save and recover endpoints preserve source-specific duplicate protection',async t=>{
  const f=setup(t), {server,url,token}=await startRecoveryServer({service:f.service})
  t.after(()=>{server.closeAllConnections();server.close()})
  const base=url.split('/#')[0],api=async(action,body)=>{const res=await fetch(base+'/api/'+action,{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify(body)});assert.equal(res.status,200);return res.json()}
  const before=createHash('sha256').update(fs.readFileSync(f.file)).digest('hex')
  assert.equal((await api('save',{sessionId:ID,note:'Saved through panel'})).launched,false)
  assert.equal((await api('recover',{sessionId:ID,stopped:true})).launched,true)
  assert.equal((await api('recover',{sessionId:ID,stopped:true})).duplicateBlocked,true);assert.equal(f.calls.length,1)
  assert.equal(createHash('sha256').update(fs.readFileSync(f.file)).digest('hex'),before)
})
test('CLI requires an explicit source and rejects invalid options',()=>{
  assert.throws(()=>parseRecoveryArgs(['recover']),/明确指定/)
  assert.throws(()=>parseRecoveryArgs(['save','--source-session',ID,'--stopped']),/无效/)
  assert.throws(()=>parseRecoveryArgs(['panel','--port','65536']),/port/)
  assert.deepEqual(parseRecoveryArgs(['recover','--source-session',ID,'--stopped']).options,{'source-session':ID,stopped:true})
  assert.equal(parseRecoveryArgs(['recover','--source-session',ID,'--stopped','--target','vscode']).options.target,'vscode')
  assert.throws(()=>parseRecoveryArgs(['recover','--source-session',ID,'--target','unknown']),/target/)
})

test('VS Code drafts save before dispatch, need no standalone Claude, and do not fabricate a native session ID',async t=>{
  const f=setup(t)
  f.service.executable=path.join(f.root,'no-standalone-claude.exe')
  const result=await f.service.recover(ID,{stopped:true,target:'vscode'})
  assert.equal(result.launched,true);assert.equal(result.draftOnly,true);assert.equal(f.calls.length,1)
  const record=f.calls[0][0]
  assert.ok(fs.existsSync(record.summaryPath));assert.equal(record.targetSessionId,null);assert.equal(record.phase,'launching')
  assert.equal(record.targetSurface,'vscode');assert.equal(record.executable,undefined)
  assert.match(record.vscodePrompt,/原工作目录/);assert.ok(record.vscodePrompt.includes(record.summaryPath))
  assert.equal(result.record.launchReceipt,'vscode-draft-requested');assert.equal(result.record.targetThreadId,null)
})
test('VS Code URI opens a fresh draft and transports Unicode and shell metacharacters as literal prompt text',()=>{
  const record={token:'handoff-test',cwd:"C:\\中文\\O'Brien & $() #?\\project",summaryPath:'C:\\摘要 #&?.md',route:{model:'test-model',permissionMode:'plan'}}
  const draft=vscodeDraft(record,record.route),url=new URL(draft.uri)
  assert.equal(url.protocol,'vscode:');assert.equal(url.hostname,'anthropic.claude-code');assert.equal(url.pathname,'/open')
  assert.equal(url.searchParams.get('prompt'),draft.prompt);assert.equal(url.searchParams.has('session'),false);assert.equal(url.hash,'')
  assert.equal(draft.prompt.split('\n')[0],record.token)
  assert.ok(draft.prompt.includes(record.cwd));assert.ok(draft.prompt.includes(record.summaryPath))
  assert.deepEqual([...url.searchParams.keys()],['prompt'])
  const spec=vscodeLaunchSpec(record,{platform:'win32'})
  assert.equal(spec.command,'explorer.exe');assert.deepEqual(spec.args,[draft.uri]);assert.equal(spec.options.shell,false);assert.equal(spec.options.windowsHide,true)
  assert.throws(()=>vscodeDraft({...record,cwd:'x'.repeat(8000)},record.route),/链接过长/)
})

test('an explicit recovery model overrides only this launch and preserves permission mode',async t=>{
  const f=setup(t), before=fs.readFileSync(f.file)
  const result=await f.service.recover(ID,{stopped:true,model:'provider/custom-model-v2'})
  assert.equal(result.record.route.model,'provider/custom-model-v2')
  assert.equal(result.record.route.permissionMode,'plan')
  assert.equal(result.source.model,'test-model')
  assert.deepEqual(fs.readFileSync(f.file),before)
  assert.equal(parseRecoveryArgs(['recover','--source-session',ID,'--model','provider/custom-model-v2']).options.model,'provider/custom-model-v2')
  assert.throws(()=>parseRecoveryArgs(['save','--source-session',ID,'--model','other']),/无效/)
  await assert.rejects(f.service.recover(ID,{stopped:true,model:'--permission-mode bypassPermissions'}),/model/)
})
test('VS Code attempts survive restart and later saves, and cannot be relaunched through the terminal route',async t=>{
  const f=setup(t)
  await Promise.all([f.service.recover(ID,{stopped:true,target:'vscode'}),f.service.recover(ID,{stopped:true,target:'vscode'})])
  assert.equal(f.calls.length,1)
  await f.service.save(ID,'updated after opening draft')
  const restarted=new ClaudeRecovery({claudeHome:f.claudeHome,stateDir:f.stateDir,launcher:async()=>assert.fail('duplicate draft')})
  const result=await restarted.recover(ID,{stopped:true,target:'terminal'})
  assert.equal(result.duplicateBlocked,true);assert.equal(result.record.targetSurface,'vscode')
})
test('unknown VS Code dispatch results remain uncertain and cannot cause an automatic second draft',async t=>{
  const f=setup(t,{failLaunch:true})
  const result=await f.service.recover(ID,{stopped:true,target:'vscode'})
  assert.equal(result.uncertain,true);assert.equal(result.record.phase,'uncertain');assert.equal(result.record.targetSessionId,null)
  assert.equal((await f.service.recover(ID,{stopped:true,target:'vscode'})).duplicateBlocked,true);assert.equal(f.calls.length,1)
})
test('VS Code also requires stopped confirmation and failed saves never dispatch a draft',async t=>{
  const f=setup(t)
  assert.equal((await f.service.recover(ID,{target:'vscode'})).needsStop,true);assert.equal(f.calls.length,0)
  const read=f.service.store.write.bind(f.service.store)
  f.service.store.write=()=>{throw new Error('disk unavailable')}
  await assert.rejects(f.service.recover(ID,{stopped:true,target:'vscode'}),/disk unavailable/);assert.equal(f.calls.length,0)
  f.service.store.write=read
  await assert.rejects(f.service.recover(ID,{stopped:true,target:'other'}),/接手入口/)
})


test('recovery summary redacts and bounds warning text before it enters saved handoff content', () => {
  const buffer = new RecoveryText()
  buffer.add('user', 'Continue the original export task')
  const secret = 'sk-0123456789abcdefghijklmnop'
  const summary = buffer.summary({
    platform: 'Claude Code', sessionId: ID, cwd: process.cwd(),
    warnings: [`Log read warning: ${secret}; password=private-value; ${'x'.repeat(3000)}`],
  })
  assert.match(summary, /Continue the original export task/)
  assert.match(summary, /已隐藏密钥/)
  assert.doesNotMatch(summary, /sk-0123456789abcdefghijklmnop|private-value/)
  const warning = summary.slice(summary.indexOf('读取提示：') + '读取提示：'.length)
  assert.ok(warning.length <= 1000)
})


test('a configured Claude home directory alias resolves local chats without weakening containment', async t => {
  const f = setup(t)
  const alias = path.join(f.root, 'claude-home-alias')
  fs.symlinkSync(f.claudeHome, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const listed = await listClaudeChats({ claudeHome: alias })
  assert.deepEqual(listed.map(chat => chat.id), [ID])
  const source = await readClaudeChat({ sessionId: ID, claudeHome: alias })
  assert.equal(source.logPath, await fs.promises.realpath(f.file))
  assert.equal(source.cwd, f.root)
  assert.match(source.summary, /original export feature/)
})

test('canonical Claude home still excludes a project linked outside the projects directory', async t => {
  const f = setup(t)
  const external = path.join(f.root, 'outside-project')
  fs.mkdirSync(external)
  fs.writeFileSync(path.join(external, OTHER + '.jsonl'), JSON.stringify(f.row('user', 'Outside project must not be selectable', { sessionId: OTHER })) + '\n')
  fs.symlinkSync(external, path.join(f.claudeHome, 'projects', 'external-link'), process.platform === 'win32' ? 'junction' : 'dir')
  const listed = await listClaudeChats({ claudeHome: f.claudeHome })
  assert.deepEqual(listed.map(chat => chat.id), [ID])
  await assert.rejects(readClaudeChat({ sessionId: OTHER, claudeHome: f.claudeHome }), /找不到/)
})
