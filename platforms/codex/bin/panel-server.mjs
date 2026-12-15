#!/usr/bin/env node
/** Zero-dependency MCP stdio server. JSON-RPC only on stdout; never calls a model. */
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createPanelService } from '../shared/panel-service.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RESOURCE_URI = 'ui://session-handoff/panel.html'
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const string = { type: 'string', minLength: 1, maxLength: 256 }
const sourceProperties = { sourceThreadId: string, activeOnly: { type: 'boolean' } }
const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const appMeta = { ui: { resourceUri: RESOURCE_URI, visibility: ['app'] } }
const actions = [
  { name: 'session_handoff_panel', title: 'Harness session handover', description: '打开当前聊天的本地交接面板，无需模型响应。', inputSchema: schema(sourceProperties), annotations: { readOnlyHint: true }, _meta: { ...appMeta, 'openai/ui': { entrypoints: [{ type: 'thread' }] } } },
  { name: 'session_handoff_home', title: 'Harness session handover', description: '打开交接面板，选择本地聊天后继续。', inputSchema: schema(sourceProperties), annotations: { readOnlyHint: true }, _meta: { ...appMeta, 'openai/ui': { entrypoints: [{ type: 'global' }] } } },
  { name: 'session_handoff_status', title: '查看交接状态', description: '读取所选聊天的本地记录与交接状态。', inputSchema: schema({ ...sourceProperties, globalView: { type: 'boolean' } }), annotations: { readOnlyHint: true }, _meta: appMeta },
  { name: 'session_handoff_prepare', title: '保存本地交接', description: '从本地历史提取并保存新的交接快照；不会创建聊天。', inputSchema: schema({ ...sourceProperties, globalView: { type: 'boolean' }, note: { type: 'string', maxLength: 2000 } }), annotations: { readOnlyHint: false, destructiveHint: false }, _meta: appMeta },
  { name: 'session_handoff_claim', title: '准备创建接手聊天', description: '为一个来源聊天登记一次创建尝试，防止重复启动。', inputSchema: schema({ recordId: string }, ['recordId']), annotations: { readOnlyHint: false, destructiveHint: false }, _meta: appMeta },
  { name: 'session_handoff_receipt', title: '登记交接回执', description: '记录界面已接受发送或发送结果不明，不假设新聊天已经完成。', inputSchema: schema({ recordId: string, outcome: { type: 'string', enum: ['accepted', 'uncertain'] }, error: { type: 'string', maxLength: 2000 } }, ['recordId', 'outcome']), annotations: { readOnlyHint: false, destructiveHint: false }, _meta: appMeta },
]

function validateArguments(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数必须是对象。')
  const spec = tool.inputSchema
  for (const key of spec.required) if (!Object.hasOwn(args, key)) throw new Error(`缺少参数 ${key}`)
  for (const [key, value] of Object.entries(args)) {
    const field = spec.properties[key]
    if (!field) throw new Error(`不支持参数 ${key}`)
    if (typeof value !== field.type) throw new Error(`参数 ${key} 类型错误`)
    if (field.type === 'string' && ((field.minLength && value.length < field.minLength) || (field.maxLength && value.length > field.maxLength))) throw new Error(`参数 ${key} 长度不正确`)
    if (field.enum && !field.enum.includes(value)) throw new Error(`参数 ${key} 值不正确`)
  }
}

function uiResource(root) {
  const html = fs.readFileSync(path.join(root, 'ui/panel.html'), 'utf8')
  const js = fs.readFileSync(path.join(root, 'ui/panel.js'), 'utf8').replace(/<\/script/gi, '<\\/script')
  if (!html.includes('<!--APP_SCRIPT-->')) throw new Error('交接面板缺少脚本插入点。')
  return { uri: RESOURCE_URI, mimeType: 'text/html;profile=mcp-app', text: html.replace('<!--APP_SCRIPT-->', `<script>${js}</script>`), _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } } }
}

export function createRpcHandler({ service = createPanelService({ codexHome: process.env.CODEX_HOME, stateDir: process.env.SESSION_HANDOFF_STATE_DIR }), root = ROOT } = {}) {
  return async function handle(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' || (Object.hasOwn(request, 'id') && !['string', 'number'].includes(typeof request.id))) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    if (!Object.hasOwn(request, 'id')) return null
    const { id, method, params = {} } = request
    let result
    try {
      if (!params || typeof params !== 'object' || Array.isArray(params)) throw Object.assign(new Error('Invalid params'), { code: -32602 })
      if (method === 'initialize') result = { protocolVersion: SUPPORTED_PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED_PROTOCOLS[0], capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } }, serverInfo: { name: 'session-handoff-panel', version: '1.5.1' }, instructions: 'The handoff panel operates from local saved history and never asks the source model to summarize.' }
      else if (method === 'ping') result = {}
      else if (method === 'tools/list') result = { tools: actions }
      else if (method === 'resources/list') result = { resources: [{ uri: RESOURCE_URI, name: 'session-handoff-panel', title: 'Harness session handover', mimeType: 'text/html;profile=mcp-app', description: '从本地记录一键交接到新聊天。' }] }
      else if (method === 'resources/templates/list') result = { resourceTemplates: [] }
      else if (method === 'resources/read') {
        if (params.uri !== RESOURCE_URI) throw Object.assign(new Error('Resource not found'), { code: -32002 })
        result = { contents: [uiResource(root)] }
      } else if (method === 'tools/call') {
        const tool = actions.find(item => item.name === params.name)
        if (!tool) throw Object.assign(new Error('Unknown tool'), { code: -32602 })
        try {
          const args = params.arguments ?? {}
          validateArguments(tool, args)
          const meta = params._meta ?? {}
          let data
          if (tool.name === 'session_handoff_home') data = await service.status(args, meta, { global: true })
          else if (tool.name === 'session_handoff_panel' || tool.name === 'session_handoff_status') data = await service.status(args, meta)
          else if (tool.name === 'session_handoff_prepare') data = await service.prepare(args, meta)
          else if (tool.name === 'session_handoff_claim') data = await service.claim(args)
          else data = await service.receipt(args)
          result = { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
        } catch (error) { result = { isError: true, content: [{ type: 'text', text: error.message }] } }
      } else throw Object.assign(new Error('Method not found'), { code: -32601 })
      return { jsonrpc: '2.0', id, result }
    } catch (error) { return { jsonrpc: '2.0', id, error: { code: error.code ?? -32603, message: error.message } } }
  }
}

export async function main() {
  const handle = createRpcHandler()
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  const pending = new Set()
  const output = value => { if (value) process.stdout.write(JSON.stringify(value) + '\n') }
  for await (const line of lines) {
    if (!line.trim()) continue
    if (Buffer.byteLength(line) > 1024 * 1024) { output({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } }); continue }
    let request
    try { request = JSON.parse(line) }
    catch { output({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue }
    const task = handle(request).then(output).catch(error => output({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32603, message: error.message } }))
    pending.add(task)
    task.finally(() => pending.delete(task))
  }
  await Promise.allSettled(pending)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write(`[session-handoff] ${error.message}\n`); process.exitCode = 1 })
