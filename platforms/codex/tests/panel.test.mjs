import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const {supportsLaunch,createRpc,HandoffController} = require('../ui/panel.js');
const capabilities = {experimental:{'openai/message':{},'openai/files':{}},serverTools:{},message:{text:{}}};
const source = {id:'chat-source',title:'继续开发',cwd:'C:/project',stats:{userMessages:3,assistantMessages:4,toolCalls:5,contextPercent:null}};
const record = {id:'record-1',prompt:'原目录 C:/project；继续开发任务。',summaryPath:'C:/summary.md',promptPath:'C:/prompt.md',phase:'prepared',source};
function setup(handlers={}) {
  const calls=[];const notifications=[];const memory=new Map();
  const storage={getItem:key=>memory.get(key)||null,setItem:(key,value)=>memory.set(key,value)};
  const rpc={
    async request(method,params){
      calls.push({method,params});
      if(handlers[method]) return handlers[method](params);
      if(method==='ui/initialize')return {hostCapabilities:capabilities};
      if(method==='ui/message')return {};
      if(method==='tools/call') {
        if(handlers[params.name])return {structuredContent:await handlers[params.name](params.arguments)};
        const values={session_handoff_status:{source,chats:[source],latest:null},session_handoff_prepare:record,session_handoff_claim:{launchAllowed:true,record},session_handoff_receipt:{...record,phase:'accepted'}};
        return {structuredContent:values[params.name]};
      }
      return {};
    },
    notify(method,params){notifications.push({method,params});}
  };
  const controller=new HandoffController(rpc,{storage});
  return {controller,calls,notifications,storage,rpc};
}
test('launch is gated on the explicit new-conversation capability',()=>{
  assert.equal(supportsLaunch(capabilities),true);
  assert.equal(supportsLaunch({serverTools:{},message:{text:{}}}),false);
  assert.equal(supportsLaunch({experimental:{'openai/message':{}},serverTools:{}}),false);
});
test('initialize handshakes before reading source; missing current source requires explicit selection',async()=>{
  const {controller,calls,notifications}=setup({session_handoff_status:()=>({source:null,chats:[source],latest:null})});
  await controller.initialize();
  assert.equal(calls[0].method,'ui/initialize');assert.equal(notifications[0].method,'ui/notifications/initialized');
  assert.equal(controller.canLaunch(),false);assert.equal(controller.selection,'');assert.equal(controller.source,null);
});
test('save-only never claims or sends a message',async()=>{
  const {controller,calls}=setup();await controller.initialize();await controller.save('继续最后错误');
  assert.equal(controller.latest.summaryPath,record.summaryPath);
  assert.equal(calls.some(call=>call.method==='ui/message'),false);
  assert.equal(calls.some(call=>call.params?.name==='session_handoff_claim'),false);
});
test('global entrypoint requires explicit source and forwards its global scope',async()=>{
  const {controller,calls}=setup({
    'ui/initialize':()=>({hostCapabilities:capabilities,hostContext:{toolInfo:{tool:{name:'session_handoff_home'}}}}),
    session_handoff_status:args=>({source:args.sourceThreadId ? source : null,chats:[source],latest:null})
  });
  await controller.initialize();
  assert.deepEqual(calls.find(call=>call.params?.name==='session_handoff_status').params.arguments,{globalView:true});
  assert.equal(controller.canLaunch(),false);
  await controller.refresh(source.id);await controller.save('继续');
  assert.deepEqual(calls.findLast(call=>call.params?.name==='session_handoff_status').params.arguments,{globalView:true,sourceThreadId:source.id,activeOnly:true});
  assert.deepEqual(calls.find(call=>call.params?.name==='session_handoff_prepare').params.arguments,{globalView:true,sourceThreadId:source.id,activeOnly:true,note:'继续'});
  assert.equal(controller.source.id,source.id);
});
test('failed refresh removes stale choices, selection and saved paths',async()=>{
  let fail=false;
  const {controller}=setup({session_handoff_status:args=>{
    if(fail)throw new Error('unavailable');
    return {source:args.sourceThreadId ? source : null,chats:[source],latest:args.sourceThreadId ? record : null};
  }});
  await controller.initialize();await controller.refresh(source.id);
  assert.equal(controller.canSave(),true);assert.equal(controller.latest.id,record.id);
  fail=true;await controller.refresh();
  assert.deepEqual(controller.chats,[]);assert.equal(controller.selection,'');assert.equal(controller.latest,null);
  assert.equal(controller.canSave(),false);assert.equal(controller.canLaunch(),false);
});
test('a vanished selection is cleared while other fresh choices remain available',async()=>{
  const other={...source,id:'other'};
  const {controller}=setup({session_handoff_status:args=>({source:null,chats:args.sourceThreadId ? [other] : [source,other]})});
  await controller.initialize();await controller.refresh(source.id);
  assert.equal(controller.selection,'');assert.deepEqual(controller.chats,[other]);
  assert.equal(controller.canSave(),false);assert.equal(controller.canLaunch(),false);
});
test('button prepares fresh local content then claims once and sends only to a new chat',async()=>{
  const {controller,calls}=setup();await controller.initialize();await controller.launch('继续排查');
  const toolCalls=calls.filter(call=>call.method==='tools/call').map(call=>call.params.name);
  assert.deepEqual(toolCalls,['session_handoff_status','session_handoff_prepare','session_handoff_claim','session_handoff_receipt']);
  const message=calls.find(call=>call.method==='ui/message');
  assert.deepEqual(message.params._meta,{'openai/message':{target:'new',send:true}});
  assert.equal(message.params.content[0].text,record.prompt);assert.equal(controller.held.phase,'accepted');
  await controller.launch('重复点击');assert.equal(calls.filter(call=>call.method==='ui/message').length,1);
});
test('double clicks while preparation is pending cannot launch twice',async()=>{
  let finish;const pending=new Promise(resolve=>{finish=resolve});
  const {controller,calls}=setup({session_handoff_prepare:()=>pending});await controller.initialize();
  const first=controller.launch('a');const second=controller.launch('b');finish(record);await Promise.all([first,second]);
  assert.equal(calls.filter(call=>call.method==='ui/message').length,1);
});
test('unknown outcome persists a blocking receipt and does not fallback to active chat',async()=>{
  const {controller,calls,storage,rpc}=setup({'ui/message':()=>{throw new Error('timeout');}});await controller.initialize();await controller.launch('');
  assert.equal(controller.held.phase,'uncertain');assert.equal(controller.canLaunch(),false);
  assert.equal(calls.find(call=>call.params?.name==='session_handoff_receipt').params.arguments.outcome,'uncertain');
  const remount=new HandoffController(rpc,{storage});await remount.initialize();assert.equal(remount.canLaunch(),false);
  assert.equal(calls.filter(call=>call.method==='ui/message').length,1);
});
test('saved new snapshot cannot clear an earlier attempt or enable duplicate launch',async()=>{
  const {controller}=setup();await controller.initialize();await controller.launch('');await controller.save('最新补充');
  assert.equal(controller.latest.phase,'prepared');assert.equal(controller.held.phase,'accepted');assert.equal(controller.canLaunch(),false);
  await controller.refresh();assert.equal(controller.canLaunch(),false);
});
test('durable previous attempt blocks even when latest save is only prepared',async()=>{
  const {controller}=setup({session_handoff_status:()=>({source,chats:[source],latest:record,attempt:{...record,phase:'uncertain'}})});
  await controller.initialize();assert.equal(controller.canLaunch(),false);assert.equal(controller.canSave(),true);
});
test('declined claim never sends a message',async()=>{
  const {controller,calls}=setup({session_handoff_claim:()=>({launchAllowed:false,record:{...record,phase:'launching'}})});
  await controller.initialize();await controller.launch('');assert.equal(calls.some(call=>call.method==='ui/message'),false);
});
test('host without new-chat capability still saves and cannot send',async()=>{
  const {controller,calls}=setup({'ui/initialize':()=>({hostCapabilities:{serverTools:{},message:{text:{}}}})});
  await controller.initialize();await controller.launch('');await controller.save('');
  assert.equal(controller.latest.id,record.id);assert.equal(calls.some(call=>call.method==='ui/message'),false);
});
test('accepted native request with a failed receipt remains accepted locally',async()=>{
  const {controller,calls}=setup({session_handoff_receipt:()=>{throw new Error('save failed')}});
  await controller.initialize();await controller.launch('');assert.equal(controller.held.phase,'accepted');assert.equal(controller.canLaunch(),false);
  assert.equal(calls.filter(call=>call.params?.name==='session_handoff_receipt').length,1);
});
test('RPC accepts only parent messages and correlates request ids',async()=>{
  const listeners=new Set();const messages=[];const parent={postMessage:message=>messages.push(message)};
  const win={parent,addEventListener:(_,fn)=>listeners.add(fn),removeEventListener:(_,fn)=>listeners.delete(fn)};
  const rpc=createRpc(win,2000);const pending=rpc.request('ping',{});const request=messages[0];
  for(const fn of listeners)fn({source:{},data:{jsonrpc:'2.0',id:request.id,result:{wrong:true}}});
  for(const fn of listeners)fn({source:parent,data:{jsonrpc:'2.0',id:'other',result:{wrong:true}}});
  for(const fn of listeners)fn({source:parent,data:{jsonrpc:'2.0',id:request.id,result:{ok:true}}});
  assert.deepEqual(await pending,{ok:true});rpc.close();assert.equal(listeners.size,0);
});
