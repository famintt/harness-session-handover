#!/usr/bin/env node
/** Runs inside the receiving terminal; it cannot launch the same record twice. */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DesktopStore } from '../shared/desktop.mjs'
import { UUID } from '../shared/claude-history.mjs'
import { supportsSessionName } from '../shared/claude-options.mjs'
export async function runTerminal({ stateDir, recordId, spawnImpl = spawn, supportsName = supportsSessionName } = {}) {
  const store = new DesktopStore(stateDir)
  const record = await store.locked(recordId, async () => {
    const current = store.read(recordId)
    if (current.kind !== 'claude-code-recovery' || current.phase !== 'launching' || current.terminalAttempted || !UUID.test(current.targetSessionId ?? '')) throw new Error('该交接已启动或结果待检查，不能重复启动')
    if (!fs.statSync(current.cwd).isDirectory()) throw new Error('原工作目录已不存在')
    return store.write({ ...current, terminalAttempted: true })
  })
  const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
  const args = ['--session-id', record.targetSessionId, '--plugin-dir', pluginRoot, '--permission-mode', record.route.permissionMode]
  const named = supportsName(record.executable)
  if (named) args.push('--name', record.token)
  if (record.route.model) args.push('--model', record.route.model)
  args.push(`${record.token}\n\n请先读取交接文档 ${JSON.stringify(record.promptPath)}，其中包含原目标、工作目录、进度与下一步；遵循文档直接继续原任务。本次已完成新会话交接，无需再次交接。`)
  const env = { ...process.env }
  delete env.CLAUDECODE
  console.log(`接手会话：${record.targetSessionId}\n工作目录：${record.cwd}\n交接文档：${record.summaryPath}`)
  try {
    return await new Promise((resolve, reject) => {
      const child = spawnImpl(record.executable, args, { cwd: record.cwd, stdio: 'inherit', shell: false, env })
      child.once('error', reject)
      child.once('spawn', () => {
        try { store.write({ ...store.read(record.id), phase: 'accepted', targetThreadId: record.targetSessionId, explicitTitleApplied: named, startedAt: new Date().toISOString() }) }
        catch (error) { console.error(`接手进程已启动，但回执保存失败：${error.message}`) }
      })
      child.once('exit', code => resolve(code ?? 1))
    })
  } catch (error) {
    store.write({ ...store.read(record.id), phase: 'uncertain', error: error.message })
    throw error
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.length !== 4 || args[0] !== '--state-dir' || args[2] !== '--record') { console.error('Usage: node bin/claude-terminal.mjs --state-dir DIR --record UUID'); process.exitCode = 1 }
  else runTerminal({ stateDir: args[1], recordId: args[3] }).then(code => { process.exitCode = code }).catch(error => { console.error(error.message); process.exitCode = 1 })
}
