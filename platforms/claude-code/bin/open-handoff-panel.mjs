#!/usr/bin/env node
/** Launch the local chooser in a detached worker without starting a handoff. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ClaudeRecovery } from '../shared/claude-recovery.mjs'
import { startRecoveryServer } from './claude-recover.mjs'

const scriptPath = fileURLToPath(import.meta.url)
const startupTimeoutMs = 8000

export function parsePanelArgs(args) {
  const options = {}
  for (let i = 0; i < args.length; i++) {
    const name = args[i].slice(2)
    if (!args[i].startsWith('--') || !['help', 'no-open', 'claude-home', 'state-dir', 'executable', 'port', 'serve'].includes(name) || Object.hasOwn(options, name)) {
      throw new Error(`Unknown or duplicate panel option: ${args[i]}`)
    }
    if (['help', 'no-open', 'serve'].includes(name)) { options[name] = true; continue }
    const value = args[++i]
    if (!value || value.startsWith('--') || value.includes('\0')) throw new Error(`--${name} requires a value`)
    options[name] = value
  }
  if (options.port !== undefined && (!/^\d+$/.test(options.port) || Number(options.port) > 65535)) throw new Error('port must be 0..65535')
  return options
}

function writeReceipt(file, update) {
  const prior = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  const next = { ...prior, ...update, updatedAt: new Date().toISOString() }
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, file)
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
  return next
}

function validatePanelUrl(raw) {
  const url = new URL(raw)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || !url.port || url.pathname !== '/' || url.search || !/^#[a-f0-9]{64}$/.test(url.hash)) {
    throw new Error('Worker returned an invalid loopback panel address')
  }
  return url.href
}

/** All platform openers receive only a generated, validated loopback URL. */
export function browserLaunchSpec(url, platform = process.platform) {
  validatePanelUrl(url)
  if (platform === 'win32') {
    const code = `$ErrorActionPreference = 'Stop'; Start-Process -FilePath '${url}' -ErrorAction Stop`
    return { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')] }
  }
  return { command: platform === 'darwin' ? 'open' : 'xdg-open', args: [url] }
}

export async function openPanelBrowser(url, { spawnImpl = spawn, platform = process.platform, timeoutMs = 2000 } = {}) {
  const spec = browserLaunchSpec(url, platform)
  return await new Promise((resolve, reject) => {
    let settled = false, timer
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error); else resolve(result)
    }
    const child = spawnImpl(spec.command, spec.args, { detached: true, windowsHide: true, shell: false, stdio: 'ignore' })
    child.once('error', error => finish(new Error(`Could not open the browser: ${error.message}`)))
    child.once('exit', (code, signal) => code === 0
      ? finish(null, { status: 'dispatched' })
      : finish(new Error(`Browser opener exited with ${signal ?? code}`)))
    child.once('spawn', () => {
      child.unref()
      // Some Linux launchers remain attached to a browser. Report only that the
      // OS request was made; never claim that a browser window was observed.
      timer = setTimeout(() => finish(null, { status: 'requested' }), timeoutMs)
    })
  })
}

function probePanel(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(new URL('/', url), response => {
      response.resume()
      if (response.statusCode === 200) resolve(); else reject(new Error(`Panel readiness returned HTTP ${response.statusCode}`))
    })
    request.setTimeout(2000, () => request.destroy(new Error('Panel readiness timed out')))
    request.once('error', reject)
  })
}

function disconnect(child) {
  if (child.connected) child.disconnect()
  child.unref()
}

export async function launchPanel(options = {}, { spawnImpl = spawn, openBrowser = openPanelBrowser, timeoutMs = startupTimeoutMs } = {}) {
  const stateDir = path.resolve(options['state-dir'] ?? path.join(os.homedir(), '.session-handoff', 'claude-recovery'))
  const runDir = path.join(stateDir, 'panels', `${Date.now()}-${randomUUID()}`)
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
  const logPath = path.join(runDir, 'server.log'), receiptPath = path.join(runDir, 'receipt.json')
  writeReceipt(receiptPath, { state: 'starting', logPath, receiptPath, startedAt: new Date().toISOString() })
  const log = fs.openSync(logPath, 'a', 0o600)
  let child, ready
  try {
    child = spawnImpl(process.execPath, [scriptPath, '--serve'], { detached: true, windowsHide: true, shell: false, stdio: ['ignore', log, log, 'ipc'] })
    fs.closeSync(log)
    ready = await new Promise((resolve, reject) => {
      let candidate, settled = false
      const timer = setTimeout(() => finish(new Error('Panel worker did not become ready in time')), timeoutMs)
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.off('message', onMessage)
        child.off('exit', onExit)
        if (error) reject(error); else resolve(value)
      }
      const onExit = (code, signal) => finish(new Error(`Panel worker exited before readiness (${signal ?? code})`))
      const onMessage = async message => {
        try {
          if (message?.type === 'error') throw new Error(message.error || 'Panel worker failed')
          if (message?.type === 'ready' && candidate === undefined) {
            candidate = { url: validatePanelUrl(message.url), pid: child.pid }
            await probePanel(candidate.url)
            if (settled) return
            child.send({ type: 'commit' }, error => { if (error) finish(error) })
          } else if (message?.type === 'committed' && candidate) finish(null, candidate)
        } catch (error) { finish(error) }
      }
      child.once('error', error => finish(error))
      child.once('exit', onExit)
      child.on('message', onMessage)
      child.once('spawn', () => child.send({ type: 'start', options: { ...options, 'state-dir': stateDir }, receiptPath }, error => { if (error) finish(error) }))
    })
    disconnect(child)
  } catch (error) {
    if (child) { child.kill(); disconnect(child) }
    else { try { fs.closeSync(log) } catch {} }
    writeReceipt(receiptPath, { state: 'failed', error: error.message })
    return { ok: false, ready: false, error: error.message, logPath, receiptPath }
  }
  let browser
  try {
    browser = options['no-open'] ? { status: 'skipped' } : await openBrowser(ready.url)
    writeReceipt(receiptPath, { browser })
    return { ok: true, ready: true, ...ready, logPath, receiptPath, browser }
  } catch (error) {
    browser = { status: 'failed', error: error.message }
    writeReceipt(receiptPath, { browser })
    return { ok: false, ready: true, ...ready, logPath, receiptPath, browser, error: `${error.message}. The local panel remains available at the returned URL.` }
  }
}

/** Worker owns the HTTP listener after the parent commits and disconnects. */
export async function servePanelWorker() {
  if (!process.send || !process.connected) throw new Error('--serve is internal and requires a parent IPC channel')
  let server, receiptPath, committed = false, starting = false, shuttingDown = false
  const watchdog = setTimeout(() => shutdown('startup-timeout'), startupTimeoutMs + 2000)
  function shutdown(reason, error) {
    if (shuttingDown) return
    shuttingDown = true
    clearTimeout(watchdog)
    try {
      if (receiptPath) writeReceipt(receiptPath, { state: error ? 'failed' : 'stopped', reason, ...(error ? { error: error.message } : {}) })
    } catch (writeError) { console.error(`Could not update the panel receipt: ${writeError.message}`) }
    if (server) { server.close(); server.closeAllConnections() }
    if (process.connected) process.disconnect()
    process.exitCode = error ? 1 : 0
  }
  process.on('disconnect', () => { if (!committed) shutdown('parent-disconnected') })
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => shutdown(signal))
  process.on('message', async message => {
    try {
      if (message?.type === 'start' && !starting) {
        starting = true
        receiptPath = message.receiptPath
        const options = message.options ?? {}
        const service = new ClaudeRecovery({ claudeHome: options['claude-home'], stateDir: options['state-dir'], executable: options.executable })
        const started = await startRecoveryServer({ service, port: Number(options.port ?? 0) })
        server = started.server
        if (shuttingDown || !process.connected) { server.close(); server.closeAllConnections(); return }
        server.on('error', error => shutdown('server-error', error))
        writeReceipt(receiptPath, { state: 'listening', pid: process.pid, url: started.url })
        console.log(`${new Date().toISOString()} loopback panel listening; no source selected`)
        process.send({ type: 'ready', url: started.url }, error => { if (error) shutdown('readiness-delivery-failed', error) })
      } else if (message?.type === 'commit' && server && !shuttingDown) {
        committed = true
        clearTimeout(watchdog)
        writeReceipt(receiptPath, { state: 'ready' })
        process.send({ type: 'committed' }, error => { if (error) shutdown('commit-delivery-failed', error) })
      }
    } catch (error) {
      console.error(error.message)
      if (process.connected) process.send({ type: 'error', error: error.message }, () => {})
      shutdown('startup-failed', error)
    }
  })
}

export async function main(args = process.argv.slice(2)) {
  const options = parsePanelArgs(args)
  if (options.help) { console.log('Open the local handoff chooser in the background. Options: --no-open --port 0 --claude-home DIR --state-dir DIR --executable FILE. No source is selected or resumed.'); return }
  if (options.serve) return await servePanelWorker()
  const result = await launchPanel(options)
  console.log(JSON.stringify(result))
  if (!result.ok) { console.error(result.error); process.exitCode = 1 }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) main().catch(error => { console.error(error.message); process.exitCode = 1 })
