(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.SessionHandoffPanel = api;
    if (root.document) api.mount(root);
  }
})(typeof window === 'undefined' ? globalThis : window, function () {
  'use strict';
  const HELD = new Set(['launching', 'queued', 'accepted', 'delivered', 'uncertain']);
  const has = (object, key) => object != null && Object.prototype.hasOwnProperty.call(object, key);
  const errorText = error => typeof error === 'string' ? error : error?.message || '操作未完成';
  function supportsLaunch(capabilities = {}) {
    return has(capabilities.experimental, 'openai/message') && has(capabilities.message, 'text') && has(capabilities, 'serverTools');
  }
  function createRpc(win, timeoutMs = 20000) {
    let counter = 0;
    const pending = new Map();
    const listeners = new Map();
    function receive(event) {
      if (event.source !== win.parent) return;
      const message = event.data;
      if (!message || message.jsonrpc !== '2.0') return;
      if (has(message, 'id') && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id); clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(message.error.message || '宿主拒绝了请求'));
        else if (has(message, 'result')) entry.resolve(message.result);
        else entry.reject(new Error('宿主返回了无法识别的响应'));
      } else if (typeof message.method === 'string') {
        for (const listener of listeners.get(message.method) || []) listener(message.params);
        if (message.method === 'ping' && has(message, 'id')) win.parent.postMessage({jsonrpc:'2.0',id:message.id,result:{}}, '*');
      }
    }
    win.addEventListener('message', receive);
    return {
      request(method, params, timeout = timeoutMs) {
        const id = `session-handoff-${++counter}`;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => { pending.delete(id); reject(new Error('响应超时；请先检查是否已创建接手聊天。')); }, timeout);
          pending.set(id, {resolve, reject, timer});
          try { win.parent.postMessage({jsonrpc:'2.0',id,method,params}, '*'); }
          catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
        });
      },
      notify(method, params = {}) { win.parent.postMessage({jsonrpc:'2.0',method,params}, '*'); },
      on(method, listener) { if (!listeners.has(method)) listeners.set(method, new Set()); listeners.get(method).add(listener); },
      close() { win.removeEventListener('message', receive); for (const entry of pending.values()) {clearTimeout(entry.timer);entry.reject(new Error('面板已关闭'));} pending.clear(); }
    };
  }
  function toolValue(value) {
    if (value?.isError) throw new Error(value.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') || '交接服务返回错误');
    if (value?.structuredContent && typeof value.structuredContent === 'object') return value.structuredContent;
    const text = value?.content?.find(item => item.type === 'text')?.text;
    if (text) {try {return JSON.parse(text);} catch {}}
    throw new Error('交接服务没有返回可用数据');
  }
  class HandoffController {
    constructor(rpc, options = {}) {
      this.rpc = rpc; this.storage = options.storage; this.changed = options.changed || (() => {});
      this.capabilities = {}; this.source = null; this.chats = []; this.latest = null; this.held = null; this.selection = ''; this.globalView = false;
      this.busy = false; this.ready = false; this.feedback = {title:'正在连接', text:'连接完成后即可交接。', tone:''};
    }
    emit() {this.changed(this);}
    setFeedback(title, text, tone = '') {this.feedback = {title,text,tone};this.emit();}
    key() {return this.source?.id ? `session-handoff:attempt:${this.source.id}` : null;}
    remember(record) {
      this.held = record;
      try {if(this.key()) this.storage?.setItem(this.key(), JSON.stringify({id:record.id,phase:record.phase,summaryPath:record.summaryPath,promptPath:record.promptPath}));} catch {}
    }
    async tool(name, args = {}) {return toolValue(await this.rpc.request('tools/call', {name, arguments:args}));}
    args() {return {...(this.globalView ? {globalView:true} : {}),...(this.selection ? {sourceThreadId:this.selection,activeOnly:true} : {})};}
    async initialize() {
      try {
        const result = await this.rpc.request('ui/initialize', {protocolVersion:'2026-01-26',appInfo:{name:'harness-session-handover',version:'1.5.1'},appCapabilities:{}});
        this.capabilities = result.hostCapabilities || {};
        this.globalView = result.hostContext?.toolInfo?.tool?.name === 'session_handoff_home';
        this.rpc.notify('ui/notifications/initialized');
        if (!has(this.capabilities, 'serverTools')) throw new Error('当前界面没有开放本地插件工具，暂时无法读取交接记录。');
        this.ready = true;
        await this.refresh();
      } catch(error) {this.setFeedback('暂时无法连接',errorText(error),'error');}
    }
    async refresh(selection) {
      if (this.busy || !this.ready) return;
      if (selection !== undefined) this.selection = selection;
      this.busy = true;this.emit();
      try {
        const state = await this.tool('session_handoff_status', this.args());
        this.source = state.source || null;this.chats = state.chats || [];this.latest = state.latest || null;this.held = null;
        const durable = state.attempt || state.latest;
        if (HELD.has(durable?.phase)) this.held = durable;
        try {const local = JSON.parse(this.storage?.getItem(this.key()) || 'null');if(local && HELD.has(local.phase)) this.held = this.held || local;} catch {}
        if (!this.source && this.selection) {
          this.selection = '';
          this.setFeedback('所选聊天已不可用','聊天可能已归档或移除，请重新选择来源。','error');
        } else if (!this.source) this.setFeedback('请选择交接来源','当前界面未提供聊天身份。列表仅显示本机未归档的聊天，请选择要恢复的聊天。');
        else if (this.held) this.showHeld();
        else if (!supportsLaunch(this.capabilities)) this.setFeedback('当前界面暂不支持直接新开聊天','仍可保存交接文档。新开聊天按钮需要宿主开放新聊天能力。');
        else this.setFeedback('可以交接','点击后会重新读取最新本地记录，保存进度并发到一个新聊天。');
      } catch(error) {
        this.source = null;this.chats = [];this.selection = '';this.latest = null;this.held = null;
        this.setFeedback('读取失败',errorText(error),'error');
      }
      finally {this.busy = false;this.emit();}
    }
    showHeld() {
      const accepted = ['accepted','delivered'].includes(this.held?.phase);
      this.setFeedback(accepted ? '交接请求已发送' : '上次创建结果需要检查', accepted ? '请在聊天列表查看接手聊天。为避免重复创建，本来源不会再次自动开聊天；仍可保存最新进度。' : '已有一次新聊天创建尝试。请先检查聊天列表，避免重复创建；交接文档仍可保存。', accepted ? 'success' : 'error');
    }
    canSave() {return this.ready && !!this.source && !this.busy;}
    canLaunch() {return this.canSave() && supportsLaunch(this.capabilities) && !this.held;}
    async prepare(note) {
      const record = await this.tool('session_handoff_prepare', {...this.args(),note: String(note || '').trim()});
      if (!record?.id || typeof record.prompt !== 'string' || !record.prompt.trim()) throw new Error('交接摘要缺少可发送的内容');
      this.latest = record;
      if(record.source) this.source = record.source;
      return record;
    }
    async save(note) {
      if (!this.canSave()) return;
      this.busy = true;this.setFeedback('正在保存','从本地记录整理交接内容…');
      try {await this.prepare(note);this.setFeedback('交接已保存','文档已写入本机，可在下方打开。尚未创建新聊天。','success');}
      catch(error) {this.setFeedback('保存失败',errorText(error),'error');}
      finally {this.busy = false;this.emit();}
    }
    async launch(note) {
      if (!this.canLaunch()) return;
      this.busy = true;this.setFeedback('正在交接','正在保存最新进度，无需等待旧模型回复…');
      let record, attempted = false, accepted = false;
      try {
        record = await this.prepare(note);
        attempted = true;
        this.remember({...record,phase:'launching'});
        const claim = await this.tool('session_handoff_claim',{recordId:record.id});
        if (!claim.launchAllowed) {this.remember(claim.record || {...record,phase:'uncertain'});this.showHeld();return;}
        const prompt = claim.record?.prompt || record.prompt;
        const response = await this.rpc.request('ui/message',{role:'user',content:[{type:'text',text:prompt}],_meta:{'openai/message':{target:'new',send:true}}},30000);
        if(response?.isError || response?.error) throw new Error(response.error?.message || '宿主未接受新聊天请求');
        accepted = true;
        this.latest = {...record,phase:'accepted'};this.remember(this.latest);
        try {await this.tool('session_handoff_receipt',{recordId:record.id,outcome:'accepted'});}
        catch {this.setFeedback('请求已发送，回执未保存','请查看新聊天。面板已保留本次尝试，不会重复发送。','success');return;}
        this.setFeedback('交接请求已发送','新聊天请求已被接收。请查看接手聊天的执行进度；原聊天仍然保留。','success');
      } catch(error) {
        if (record && attempted && !accepted) {
          this.remember({...record,phase:'uncertain'});
          try {await this.tool('session_handoff_receipt',{recordId:record.id,outcome:'uncertain',error:errorText(error).slice(0,1500)});} catch {}
          this.setFeedback('创建结果尚未确认',`${errorText(error)}\n交接文档已保存，请先检查聊天列表，不要重复创建。`,'error');
        } else this.setFeedback('交接失败',errorText(error),'error');
      } finally {this.busy = false;this.emit();}
    }
    async openFile() {
      if (!this.latest?.summaryPath || !has(this.capabilities.experimental,'openai/files')) return;
      try {await this.rpc.request('openai/files/open',{path:this.latest.summaryPath});}
      catch(error) {this.setFeedback('无法打开文档',errorText(error),'error');}
    }
  }
  function mount(win) {
    const doc = win.document;const byId = id => doc.getElementById(id);
    const rpc = createRpc(win);
    let storage;try{storage=win.sessionStorage;}catch{}
    function render(controller) {
      const {source,feedback,latest,busy} = controller;
      byId('source-title').textContent = source?.title || (controller.ready ? '未选择聊天' : '正在读取当前聊天…');
      byId('source-id').textContent = source ? `${source.id}${source.cwd ? '\n'+source.cwd : ''}` : '';
      const stats = source?.stats || {};
      const messages = Number.isFinite(stats.userMessages) && Number.isFinite(stats.assistantMessages) ? stats.userMessages+stats.assistantMessages : null;
      byId('messages').textContent = messages === null ? '—' : messages.toLocaleString('zh-CN');
      byId('tools').textContent = Number.isFinite(stats.toolCalls) ? stats.toolCalls.toLocaleString('zh-CN') : '—';
      const percent = Number.isFinite(stats.contextPercent) ? Math.min(100,Math.max(0,stats.contextPercent)) : null;
      byId('context').textContent = percent === null ? '—' : `${Math.round(percent)}%`;
      byId('context-bar').style.width = `${percent || 0}%`;
      byId('status-title').textContent = feedback.title;byId('status-text').textContent = feedback.text;byId('status').dataset.tone = feedback.tone;
      byId('warnings').textContent = (source?.warnings || []).join('\n');byId('warnings').hidden = !source?.warnings?.length;
      const select = byId('source-select');
      const selectable = !source || !!controller.selection;
      select.hidden = !selectable;byId('source-select-label').hidden = !selectable;
      if (selectable) {
        const options = [{id:'',title:'请选择聊天'},...controller.chats];
        const signature = JSON.stringify(options.map(item => [item.id,item.title]));
        if(select.dataset.signature !== signature) {select.replaceChildren(...options.map(item => {const option = doc.createElement('option');option.value=item.id;option.textContent=item.title || item.id;return option;}));select.dataset.signature=signature;}
        select.value = controller.selection;select.disabled=busy;
      }
      byId('launch').disabled = !controller.canLaunch();byId('save').disabled = !controller.canSave();byId('refresh').disabled = busy || !controller.ready;byId('note').disabled=busy;
      byId('launch').textContent = busy ? '正在处理…' : '交接并新开聊天';
      byId('saved').hidden = !latest?.summaryPath;byId('saved-path').textContent = latest?.summaryPath || '';
      byId('open-file').hidden = !has(controller.capabilities.experimental,'openai/files');
      rpc.notify('ui/notifications/size-changed',{height:doc.documentElement.scrollHeight});
    }
    const controller = new HandoffController(rpc,{storage,changed:render});
    byId('launch').addEventListener('click',()=>controller.launch(byId('note').value));
    byId('save').addEventListener('click',()=>controller.save(byId('note').value));
    byId('refresh').addEventListener('click',()=>controller.refresh());
    byId('source-select').addEventListener('change',event=>controller.refresh(event.target.value));
    byId('open-file').addEventListener('click',()=>controller.openFile());
    controller.initialize();
    return controller;
  }
  return {createRpc,supportsLaunch,toolValue,HandoffController,mount};
});
