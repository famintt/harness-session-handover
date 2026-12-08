import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { browserLaunchSpec, launchPanel, openPanelBrowser, parsePanelArgs } from '../bin/open-handoff-panel.mjs'

const run = promisify(execFile)
const script = fileURLToPath(new URL('../bin/open-handoff-panel.mjs', import.meta.url))
const sampleUrl = 'http://127.0.0.1:12345/#' + 'a'.repeat(64)
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-panel-launcher-'))
  const claudeHome = path.join(root, 'claude'), stateDir = path.join(root, 'state')
  fs.mkdirSync(path.join(claudeHome, 'projects'), { recursive: true })
  const settings = path.join(claudeHome, 'settings.json')
  const settingsText = JSON.stringify({ model: 'user-selected-model', permissions: { defaultMode: 'plan' } })
  fs.writeFileSync(settings, settingsText)
  const pids = []
  t.after(async () => {
    for (const pid of pids) {
      try { process.kill(pid) } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    for (let i = 0; i < 100; i++) {
      const alive = pids.some(pid => { try { process.kill(pid, 0); return true } catch { return false } })
      if (!alive) break
      await delay(20)
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  return { root, claudeHome, stateDir, pids, settings, settingsText, options: { 'claude-home': claudeHome, 'state-dir': stateDir, 'no-open': true } }
}

function getPanel(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(new URL('/', url), response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk })
      response.once('end', () => resolve({ status: response.statusCode, body }))
    })
    request.setTimeout(2000, () => request.destroy(new Error('HTTP test timeout')))
    request.once('error', reject)
  })
}

test('launcher accepts only panel options and rejects automatic source or recovery inputs', () => {
  assert.deepEqual(parsePanelArgs(['--no-open', '--port', '0']), { 'no-open': true, port: '0' })
  for (const args of [['--stopped'], ['--source-session', 'latest'], ['--model', 'invented'], ['recover'], ['--port', '65536'], ['--port', '0', '--port', '1']]) {
    assert.throws(() => parsePanelArgs(args))
  }
})

test('platform browser openers reject external or injectable URLs and never use a shell', async () => {
  const windows = browserLaunchSpec(sampleUrl, 'win32')
  assert.equal(windows.command, 'powershell.exe')
  assert.match(Buffer.from(windows.args.at(-1), 'base64').toString('utf16le'), /Start-Process -FilePath 'http:\/\/127\.0\.0\.1/)
  assert.deepEqual(browserLaunchSpec(sampleUrl, 'darwin'), { command: 'open', args: [sampleUrl] })
  assert.deepEqual(browserLaunchSpec(sampleUrl, 'linux'), { command: 'xdg-open', args: [sampleUrl] })
  for (const url of ['https://example.com/', 'http://localhost:12345/#' + 'a'.repeat(64), sampleUrl.replace('127.', "user'@127."), sampleUrl + "';bad"]) assert.throws(() => browserLaunchSpec(url))
  let spec
  const result = await openPanelBrowser(sampleUrl, { platform: 'linux', spawnImpl: (command, args, options) => {
    spec = { command, args, options }
    const child = new EventEmitter(); child.unref = () => {}
    queueMicrotask(() => { child.emit('spawn'); child.emit('exit', 0, null) })
    return child
  } })
  assert.equal(spec.options.shell, false)
  assert.equal(spec.options.windowsHide, true)
  assert.equal(spec.options.detached, true)
  assert.equal(result.status, 'dispatched')
})

test('browser spawn and nonzero exit errors are reported, and long-lived launchers are only requested', async () => {
  for (const [event, value] of [['error', new Error('browser missing')], ['exit', 3]]) {
    await assert.rejects(openPanelBrowser(sampleUrl, { spawnImpl: () => {
      const child = new EventEmitter(); child.unref = () => {}
      queueMicrotask(() => { child.emit('spawn'); child.emit(event, value) })
      return child
    } }), /browser|Browser/)
  }
  const result = await openPanelBrowser(sampleUrl, { timeoutMs: 10, spawnImpl: () => {
    const child = new EventEmitter(); child.unref = () => {}
    queueMicrotask(() => child.emit('spawn'))
    return child
  } })
  assert.equal(result.status, 'requested')
})

test('ordinary node launcher exits while its detached panel stays reachable and no recovery runs', async t => {
  const f = fixture(t)
  const before = Date.now()
  const output = await run(process.execPath, [script, '--no-open', '--claude-home', f.claudeHome, '--state-dir', f.stateDir], { timeout: 12000, windowsHide: true })
  const result = JSON.parse(output.stdout.trim())
  if (result.pid) f.pids.push(result.pid)
  assert.equal(result.ok, true)
  assert.equal(result.ready, true)
  assert.equal(result.browser.status, 'skipped')
  assert.ok(Date.now() - before < 11000)
  await delay(100)
  assert.equal((await getPanel(result.url)).status, 200)
  const receipt = JSON.parse(fs.readFileSync(result.receiptPath, 'utf8'))
  assert.equal(receipt.pid, result.pid)
  assert.equal(receipt.state, 'ready')
  assert.equal(receipt.browser.status, 'skipped')
  assert.match(fs.readFileSync(result.logPath, 'utf8'), /no source selected/)
  assert.deepEqual(fs.readdirSync(f.stateDir), ['panels'])
  assert.equal(fs.readFileSync(f.settings, 'utf8'), f.settingsText)
  assert.deepEqual(fs.readdirSync(path.join(f.claudeHome, 'projects')), [])
})

test('browser failure preserves a ready panel but returns failure with a usable receipt and URL', async t => {
  const f = fixture(t)
  const result = await launchPanel({ ...f.options, 'no-open': false }, { openBrowser: async url => {
    assert.equal((await getPanel(url)).status, 200)
    throw new Error('No browser available')
  } })
  if (result.pid) f.pids.push(result.pid)
  assert.equal(result.ok, false)
  assert.equal(result.ready, true)
  assert.equal(result.browser.status, 'failed')
  assert.match(result.error, /remains available/)
  assert.equal((await getPanel(result.url)).status, 200)
  assert.equal(JSON.parse(fs.readFileSync(result.receiptPath, 'utf8')).browser.status, 'failed')
})

test('a port conflict exits nonzero, records failure and never opens a browser', async t => {
  const f = fixture(t), occupied = http.createServer()
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => occupied.close(resolve)))
  await assert.rejects(run(process.execPath, [script, '--no-open', '--claude-home', f.claudeHome, '--state-dir', f.stateDir, '--port', String(occupied.address().port)], { timeout: 12000, windowsHide: true }), error => {
    assert.equal(error.code, 1)
    const result = JSON.parse(error.stdout.trim())
    assert.equal(result.ok, false)
    assert.equal(result.ready, false)
    assert.match(result.error, /EADDRINUSE|address already in use/)
    assert.equal(JSON.parse(fs.readFileSync(result.receiptPath, 'utf8')).state, 'failed')
    return true
  })
})

test('startup timeout kills an unready worker and does not report success or open a browser', async t => {
  const f = fixture(t)
  let killed = false, opened = false, spec
  const result = await launchPanel(f.options, { timeoutMs: 10, openBrowser: async () => { opened = true }, spawnImpl: (command, args, options) => {
    spec = { command, args, options }
    const child = new EventEmitter()
    Object.assign(child, { connected: true, send: (_message, callback) => callback?.(), disconnect: () => { child.connected = false }, unref: () => {}, kill: () => { killed = true } })
    queueMicrotask(() => child.emit('spawn'))
    return child
  } })
  assert.equal(result.ok, false)
  assert.equal(result.ready, false)
  assert.equal(killed, true)
  assert.equal(opened, false)
  assert.equal(spec.options.shell, false)
  assert.equal(spec.options.windowsHide, true)
  assert.equal(spec.options.detached, true)
  assert.deepEqual(spec.args, [script, '--serve'])
  assert.match(result.error, /did not become ready/)
})

test('worker shuts down if its parent disconnects before committing the ready server', async t => {
  const f = fixture(t)
  const receiptPath = path.join(f.root, 'early-receipt.json')
  const child = spawn(process.execPath, [script, '--serve'], { windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const exited = new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject) })
  child.once('spawn', () => child.send({ type: 'start', options: f.options, receiptPath }))
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker did not send ready')), 8000)
    child.on('message', message => { if (message.type === 'ready') { clearTimeout(timer); resolve(message.url) } })
    child.once('error', reject)
  })
  assert.equal((await getPanel(url)).status, 200)
  child.disconnect()
  assert.equal(await exited, 0)
  assert.equal(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).reason, 'parent-disconnected')
  await assert.rejects(getPanel(url))
})

test('internal serve mode cannot silently run as an unmanaged foreground server', async () => {
  await assert.rejects(run(process.execPath, [script, '--serve'], { timeout: 3000, windowsHide: true }), error => error.code === 1 && /requires a parent IPC channel/.test(error.stderr))
})
