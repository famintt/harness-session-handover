#!/usr/bin/env node
/** An external recovery entry point; the source model never needs to respond. */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ClaudeRecovery } from '../shared/claude-recovery.mjs'
import { diagnoseModelConfig } from '../shared/model-diagnostics.mjs'
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
export const HELP = `Harness session handover · Claude Code 1.4.0 — 独立于旧聊天的本地恢复

node bin/claude-recover.mjs panel [--open] [--port 0]
node bin/claude-recover.mjs list
node bin/claude-recover.mjs save --source-session UUID [--note TEXT]
node bin/claude-recover.mjs recover --source-session UUID --stopped [--target vscode|terminal] [--note TEXT] [--model MODEL_ID]
node bin/claude-recover.mjs status --source-session UUID
node bin/claude-recover.mjs diagnose [--cwd PROJECT_DIR] [--model MODEL_ID]

通用参数：--claude-home DIR --state-dir DIR --executable ABSOLUTE_CLAUDE_EXE
默认读取 ~/.claude/projects（或 CLAUDE_CONFIG_DIR），记录写入 ~/.session-handoff/claude-recovery。
save 仅保存；recover 默认打开 VS Code 新聊天并预填提示，需用户核对设置后发送；--target terminal 新开交互终端。
先在 VS Code 点停止（终端中按 Ctrl+C），再使用 --stopped。VS Code 需先打开原项目目录。
同一来源仅允许一次启动尝试；结果不明时先检查已记录的目标会话，不自动重试。
Windows 可双击 open-handoff-panel.cmd，不需要向卡住的模型发送消息。
`
export function parseRecoveryArgs(args) {
  const [raw = 'help', ...tail] = args, command = ['--help','-h'].includes(raw) ? 'help' : raw
  const allowed = { help: [], panel: ['open','port'], list: [], save: ['source-session','note'], recover: ['source-session','note','stopped','target','model'], status: ['source-session'], diagnose: ['cwd','model'] }
  if (!Object.hasOwn(allowed, command)) throw new Error('未知命令：' + command)
  const common = ['claude-home','state-dir','executable'], options = {}
  for (let i = 0; i < tail.length; i++) {
    const key = tail[i].slice(2)
    if (!tail[i].startsWith('--') || ![...allowed[command], ...common].includes(key) || Object.hasOwn(options,key)) throw new Error('无效或重复参数：' + tail[i])
    if (['open','stopped'].includes(key)) { options[key] = true; continue }
    const value = tail[++i]
    if (!value || value.startsWith('--') || value.includes('\0')) throw new Error('--' + key + ' 缺少值')
    options[key] = value
  }
  if (['save','recover','status'].includes(command) && !options['source-session']) throw new Error('必须明确指定 --source-session；不会默认选择最近聊天')
  if (options.port && (!/^\d+$/.test(options.port) || Number(options.port) > 65535)) throw new Error('port 必须是 0..65535')
  if (options.target && !['vscode','terminal'].includes(options.target)) throw new Error('target 必须是 vscode 或 terminal')
  return { command, options }
}
export async function startRecoveryServer({ service = new ClaudeRecovery(), port = 0, token = randomBytes(32).toString('hex') } = {}) {
  let expectedHost = ''
  const json = (res, code, value) => { res.writeHead(code, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store' }); res.end(JSON.stringify(value)) }
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.host !== expectedHost) return json(res, 403, { error:'Host rejected' })
      const url = new URL(req.url, `http://${expectedHost}`)
      res.setHeader('X-Content-Type-Options','nosniff')
      res.setHeader('Referrer-Policy','no-referrer')
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
      const assets = { '/':['claude-recovery.html','text/html'], '/app.js':['claude-recovery.js','text/javascript'], '/style.css':['claude-recovery.css','text/css'] }
      if (req.method === 'GET' && Object.hasOwn(assets, url.pathname)) {
        const [file,type] = assets[url.pathname]
        res.writeHead(200, { 'Content-Type':type + '; charset=utf-8', 'Cache-Control':'no-store' })
        return res.end(fs.readFileSync(path.join(root,'ui',file)))
      }
      if (!url.pathname.startsWith('/api/') || req.method !== 'POST') return json(res, 404, { error:'Not found' })
      if (req.headers.authorization !== `Bearer ${token}`) return json(res, 403, { error:'Missing or invalid local access token' })
      if (req.headers.origin && req.headers.origin !== `http://${expectedHost}`) return json(res,403,{error:'Origin rejected'})
      let bytes = 0, chunks = []
      for await (const chunk of req) { bytes += chunk.length; if (bytes > 16384) return json(res,413,{error:'Request too large'}); chunks.push(chunk) }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求格式错误')
      let result
      if (url.pathname === '/api/list') result = { chats: await service.list() }
      else if (url.pathname === '/api/status') result = await service.status(body.sessionId)
      else if (url.pathname === '/api/save') result = await service.save(body.sessionId, body.note)
      else if (url.pathname === '/api/recover') result = await service.recover(body.sessionId, { note:body.note, stopped:body.stopped === true, target:body.target ?? 'vscode', model:body.model })
      else return json(res,404,{error:'Not found'})
      json(res,200,result)
    } catch (error) { json(res,400,{error:error.message}) }
  })
  server.requestTimeout = 30000
  server.headersTimeout = 10000
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(port,'127.0.0.1',resolve) })
  expectedHost = `127.0.0.1:${server.address().port}`
  return { server, url:`http://${expectedHost}/#${token}`, token }
}
export async function main(args = process.argv.slice(2)) {
  const { command, options } = parseRecoveryArgs(args)
  if (command === 'help') { console.log(HELP); return }
  if (command === 'diagnose') {
    console.log(JSON.stringify(diagnoseModelConfig({ claudeHome: options['claude-home'], cwd: options.cwd, selectedModel: options.model }), null, 2))
    return
  }
  const service = new ClaudeRecovery({ claudeHome:options['claude-home'], stateDir:options['state-dir'], executable:options.executable })
  if (command === 'panel') {
    const { server, url } = await startRecoveryServer({ service, port:Number(options.port ?? 0) })
    console.log(`Harness session handover · Claude Code 1.4.0\n请在本机浏览器打开：${url}\n保持此窗口运行；Ctrl+C 关闭面板服务。`)
    if (options.open) {
      const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
      const child = spawn(command,[url],{stdio:'ignore',shell:false,windowsHide:true})
      child.once('error',error => console.error('自动打开浏览器失败，请使用上面的地址：' + error.message))
      child.unref()
    }
    for (const sig of ['SIGINT','SIGTERM']) process.once(sig,() => { server.close(); server.closeAllConnections() })
    return
  }
  const id = options['source-session']
  const result = command === 'list' ? await service.list() : command === 'status' ? await service.status(id) : command === 'save' ? await service.save(id,options.note) : await service.recover(id,{note:options.note,stopped:options.stopped === true,target:options.target ?? 'vscode',model:options.model})
  console.log(JSON.stringify(result,null,2))
  if (result.needsStop || result.uncertain) process.exitCode = 1
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1 })
