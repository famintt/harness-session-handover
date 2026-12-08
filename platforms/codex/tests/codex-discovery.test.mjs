import assert from 'node:assert/strict'
import { win32 } from 'node:path'
import test from 'node:test'

import { findCodexExecutable } from '../adapters/codex/adapter.mjs'

// These fixtures model Windows even when the test runner is Linux.
const { join } = win32
const windowsRoot = 'C:\\Program Files'
const packageRoot = join(windowsRoot, 'WindowsApps')

function fakeFs({ directories = {}, files = [] } = {}) {
  return {
    readdirSync(path) {
      if (directories[path]) return directories[path]
      const error = new Error(`ENOENT: ${path}`)
      error.code = 'ENOENT'
      throw error
    },
    existsSync(path) {
      return files.includes(path)
    },
  }
}

test('Windows desktop bundle is discovered when codex is not on PATH', () => {
  const older = join(packageRoot, 'OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0', 'app', 'resources', 'codex.exe')
  const newer = join(packageRoot, 'OpenAI.Codex_26.1300.1.0_x64__2p2nqsd0c76g0', 'app', 'resources', 'codex.exe')
  const unrelated = join(packageRoot, 'OpenAI.CodexPrimaryRuntime.v26-1205-1369-0_x64__3k8sg7r9htsxt', 'app', 'resources', 'codex.exe')
  const fs = fakeFs({
    directories: {
      [packageRoot]: [
        'OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0',
        'OpenAI.Codex_26.1300.1.0_x64__2p2nqsd0c76g0',
        'OpenAI.CodexPrimaryRuntime.v26-1205-1369-0_x64__3k8sg7r9htsxt',
      ],
    },
    files: [older, newer, unrelated],
  })
  const found = findCodexExecutable({
    platform: 'win32',
    env: { ProgramFiles: windowsRoot, PATH: '' },
    ...fs,
  })
  assert.equal(found, newer)
})

test('SESSION_HANDOFF_CODEX_EXE wins over PATH and the desktop bundle', () => {
  const explicit = join('D:\\', 'tools', 'codex.exe')
  const onPath = join('C:\\', 'bin', 'codex.exe')
  const fs = fakeFs({ files: [explicit, onPath] })
  const found = findCodexExecutable({
    platform: 'win32',
    env: {
      SESSION_HANDOFF_CODEX_EXE: explicit,
      ProgramFiles: windowsRoot,
      PATH: join('C:\\', 'bin'),
    },
    ...fs,
  })
  assert.equal(found, explicit)
})

test('a codex already on PATH is preferred over the desktop bundle', () => {
  const onPath = join('C:\\', 'bin', 'codex.exe')
  const bundled = join(packageRoot, 'OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0', 'app', 'resources', 'codex.exe')
  const fs = fakeFs({
    directories: { [packageRoot]: ['OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0'] },
    files: [onPath, bundled],
  })
  const found = findCodexExecutable({
    platform: 'win32',
    env: { ProgramFiles: windowsRoot, PATH: `C:\\Windows;${join('C:\\', 'bin')}` },
    ...fs,
  })
  assert.equal(found, onPath)
})

test('nothing installed returns null so the caller can report a spawn error', () => {
  const fs = fakeFs({ directories: { [packageRoot]: ['NotCodex_1.0.0_x64__abc'] } })
  const found = findCodexExecutable({ platform: 'win32', env: { ProgramFiles: windowsRoot, PATH: '' }, ...fs })
  assert.equal(found, null)
})

test('desktop bundle is preferred over a cmd shim on PATH', () => {
  const shim = join('C:\\', 'npm', 'codex.cmd')
  const bundled = join(packageRoot, 'OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0', 'app', 'resources', 'codex.exe')
  const fs = fakeFs({
    directories: { [packageRoot]: ['OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0'] },
    files: [shim, bundled],
  })
  const found = findCodexExecutable({
    platform: 'win32',
    env: { ProgramFiles: windowsRoot, PATH: join('C:\\', 'npm') },
    ...fs,
  })
  assert.equal(found, bundled)
})

test('a lone cmd shim is returned so the adapter can refuse it explicitly', () => {
  const shim = join('C:\\', 'npm', 'codex.cmd')
  const fs = fakeFs({ files: [shim] })
  const found = findCodexExecutable({
    platform: 'win32',
    env: { ProgramFiles: windowsRoot, PATH: join('C:\\', 'npm') },
    ...fs,
  })
  assert.equal(found, shim)
})

test('non-Windows platforms only consult PATH', () => {
  const onPath = '/usr/local/bin/codex'
  const fs = fakeFs({ files: [onPath] })
  assert.equal(findCodexExecutable({ platform: 'linux', env: { PATH: '/usr/local/bin' }, ...fs }), onPath)
  assert.equal(findCodexExecutable({ platform: 'linux', env: { PATH: '' }, ...fs }), null)
})

test('unreadable WindowsApps directory is ignored instead of throwing', () => {
  const fs = {
    readdirSync() { const error = new Error('EACCES'); error.code = 'EACCES'; throw error },
    existsSync() { return false },
  }
  assert.equal(findCodexExecutable({ platform: 'win32', env: { ProgramFiles: windowsRoot, PATH: '' }, ...fs }), null)
})
