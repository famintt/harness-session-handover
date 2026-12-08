(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const token = location.hash.slice(1);
  let chats = [], busy = false, attempt = null;
  const message = (text,error=false) => { $('status').textContent=text; $('status').className=error?'error':''; };
  function controls() {
    const selected = !!$('source').value;
    $('source').disabled=busy; $('refresh').disabled=busy; $('note').disabled=busy; $('stopped').disabled=busy; $('target').disabled=busy||!!attempt;
    $('save').disabled=busy||!selected; $('recover').disabled=busy||!selected||!$('stopped').checked||!!attempt;
    const vscode=$('target').value==='vscode';
    $('recover').textContent=vscode?'保存并在 VS Code 新开聊天':'交接并新开终端';
    $('target-help').textContent=vscode?'先在 VS Code 打开原项目。新聊天会预填接手提示；请核对项目目录、模型和权限后点击发送。此入口不自动继承模型或权限，也不自动发送。':'先停止旧运行。新 PowerShell 窗口会在原目录启动交互式 Claude Code，需本机提供 claude.exe。';
  }
  async function api(action,body={}) {
    const res=await fetch('/api/'+action,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)});
    const value=await res.json(); if(!res.ok||value.error&&!value.record)throw new Error(value.error||'请求失败'); return value;
  }
  function show(record) {
    $('result').hidden=!record; if(!record)return;
    const phase={prepared:'文档已保存',launching:'已请求打开接手终端，请检查新窗口',accepted:'接手进程已启动',uncertain:'启动结果待检查'};
    const vscode=record.targetSurface==='vscode';
    const status=vscode&&record.phase==='launching'?'已请求在 VS Code 新开聊天并预填提示，等待用户核对后发送':phase[record.phase]||record.phase;
    $('receipt').textContent=`状态：${status}\n来源：${record.sourceSessionId}\n原目录：${record.cwd}\n交接文档：${record.summaryPath}\n接手会话：${vscode?'由 VS Code 分配，当前未获得会话回执':record.targetSessionId||'尚未启动'}${record.error?'\n原因：'+record.error:''}`;
    $('summary').textContent=record.summary;
    $('continue-prompt').value=record.vscodePrompt||record.prompt;
  }
  async function work(fn) { if(busy)return;busy=true;controls();try{await fn()}catch(error){message(error.message,true)}finally{busy=false;controls()} }
  async function selected() {
    attempt=null;show(null);$('stopped').checked=false;
    const source=chats.find(x=>x.id===$('source').value);
    $('details').textContent=source?`${source.cwd} · ${source.id}`:'请核对来源和工作目录，再继续。';
    if(!source){controls();return;}
    const value=await api('status',{sessionId:source.id});attempt=value.attempt;show(value.attempt||value.latest);
    if(attempt)$('target').value=attempt.targetSurface||'terminal';
    message(attempt?'此来源已有启动尝试。请检查 VS Code 或接手终端；仍可保存最新交接文档。':'来源已核对。可先保存交接，停止旧运行后再新开会话。');
  }
  $('source').addEventListener('change',()=>work(selected));
  $('stopped').addEventListener('change',controls);
  $('target').addEventListener('change',controls);
  $('copy').addEventListener('click',async()=>{
    try{await navigator.clipboard.writeText($('continue-prompt').value);message('接手提示已复制。请先检查已有聊天，再在原项目的新聊天中粘贴。')}
    catch{$('continue-prompt').focus();$('continue-prompt').select();message('请按 Ctrl+C 复制已选中的接手提示。')}
  });
  $('refresh').addEventListener('click',()=>work(async()=>{
    const previous=$('source').value;chats=(await api('list')).chats;
    $('source').replaceChildren(new Option('请选择要交接的会话',''));
    for(const [index,chat] of chats.entries())$('source').add(new Option(`${index+1}. ${chat.title} · ${chat.cwd}`,chat.id));
    if(chats.some(x=>x.id===previous))$('source').value=previous;
    await selected();if(!chats.length)message('没有找到可交接的本地主会话记录。可用 --claude-home 指定 Claude 数据目录。');
  }));
  for(const action of ['save','recover'])$(action).addEventListener('click',()=>work(async()=>{
    const result=await api(action,{sessionId:$('source').value,note:$('note').value,stopped:$('stopped').checked,target:$('target').value});
    show(result.record);
    if(result.launched||result.duplicateBlocked||result.uncertain)attempt=result.record;
    if(result.uncertain)message('交接文档已保存，启动结果待检查：'+result.error,true);
    else if(result.duplicateBlocked)message('已有启动尝试，已阻止重复创建。请检查记录中的接手会话。');
    else if(result.needsStop)message('文档已保存。请先停止旧运行，再勾选确认。');
    else message(result.launched?(result.draftOnly?'已请求在 VS Code 新开聊天。请核对项目、模型与权限，并点击发送；尚未确认聊天创建或任务开始。':'已请求打开接手终端。进程启动不代表原任务已完成；刷新列表可核对回执。'):'交接文档已保存。');
  }));
  if(!token){message('访问令牌缺失，请使用启动窗口给出的完整地址。',true);controls();}
  else $('refresh').click();
})();
