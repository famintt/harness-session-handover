import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { installHandoffAlias } from '../bin/install-handoff.mjs'
import { analyzeModelConfig, diagnoseModelConfig } from '../shared/model-diagnostics.mjs'
import { supportsSessionName } from '../shared/claude-options.mjs'

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-install-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, home: path.join(root, 'claude') }
}
test('short alias installs without CLI or settings changes and repeated installation is stable', t => {
  const { home } = fixture(t)
  fs.mkdirSync(home)
  const settings = '{"env":{"ANTHROPIC_MODEL":"provider-model-a"},"permissions":{"defaultMode":"manual"}}\n'
  fs.writeFileSync(path.join(home, 'settings.json'), settings)
  const result = installHandoffAlias({ claudeHome: home })
  assert.equal(result.status, 'installed')
  const text = fs.readFileSync(result.path, 'utf8')
  assert.match(text, /\$ARGUMENTS/)
  assert.match(text, /\$\{CLAUDE_SESSION_ID\}/)
  assert.ok(text.includes(path.join(pluginRoot, 'skills/handoff/SKILL.md').replaceAll('\\', '/')))
  assert.equal(installHandoffAlias({ claudeHome: home }).status, 'unchanged')
  assert.equal(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'), settings)
})
test('existing commands and skills remain untouched, including a modified managed alias', t => {
  const { home } = fixture(t)
  const commands = path.join(home, 'commands')
  fs.mkdirSync(commands, { recursive: true })
  const file = path.join(commands, 'handoff.md')
  fs.writeFileSync(file, 'User-owned handoff workflow')
  assert.equal(installHandoffAlias({ claudeHome: home }).status, 'conflict')
  assert.equal(fs.readFileSync(file, 'utf8'), 'User-owned handoff workflow')
  fs.unlinkSync(file)
  fs.mkdirSync(path.join(home, 'skills', 'handoff'), { recursive: true })
  assert.equal(installHandoffAlias({ claudeHome: home }).status, 'conflict')
  fs.rmdirSync(path.join(home, 'skills', 'handoff'))
  assert.equal(installHandoffAlias({ claudeHome: home }).status, 'installed')
  fs.appendFileSync(file, '\nUser customization')
  assert.equal(installHandoffAlias({ claudeHome: home }).status, 'conflict')
  assert.equal(installHandoffAlias({ claudeHome: home, action: 'uninstall' }).status, 'conflict')
  assert.match(fs.readFileSync(file, 'utf8'), /User customization/)
})
test('owned alias moves to a new plugin installation and uninstalls only its own files', t => {
  const { root, home } = fixture(t)
  installHandoffAlias({ claudeHome: home })
  const other = path.join(root, 'plugin with spaces')
  fs.mkdirSync(path.join(other, 'skills', 'handoff'), { recursive: true })
  fs.writeFileSync(path.join(other, 'skills', 'handoff', 'SKILL.md'), 'updated skill')
  const result = installHandoffAlias({ claudeHome: home, pluginRoot: other })
  assert.equal(result.status, 'updated')
  assert.ok(fs.readFileSync(result.path, 'utf8').includes(other.replaceAll('\\', '/')))
  fs.writeFileSync(path.join(home, 'commands', 'other.md'), 'preserve')
  assert.equal(installHandoffAlias({ claudeHome: home, action: 'uninstall' }).status, 'removed')
  assert.equal(fs.existsSync(result.path), false)
  assert.equal(fs.readFileSync(path.join(home, 'commands', 'other.md'), 'utf8'), 'preserve')
})
test('interrupted ownership metadata and linked command directories are not overwritten', t => {
  const { root, home } = fixture(t)
  const external = path.join(root, 'external')
  fs.mkdirSync(external)
  fs.mkdirSync(home)
  fs.symlinkSync(external, path.join(home, 'commands'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(installHandoffAlias({ claudeHome: home }).status, 'conflict')
  assert.deepEqual(fs.readdirSync(external), [])
  fs.unlinkSync(path.join(home, 'commands'))
  const first = installHandoffAlias({ claudeHome: home })
  fs.writeFileSync(path.join(home, 'commands', '.harness-session-handover-handoff.json'), '{partial')
  const content = fs.readFileSync(first.path, 'utf8')
  assert.equal(installHandoffAlias({ claudeHome: home }).status, 'conflict')
  assert.equal(fs.readFileSync(first.path, 'utf8'), content)
})

test('CLI alias installation supports Unicode and spaces through CLAUDE_CONFIG_DIR', t => {
  const { root } = fixture(t)
  const home = path.join(root, 'Claude 配置 with spaces'), movedPlugin = path.join(root, '交接插件 with spaces')
  fs.mkdirSync(path.join(movedPlugin, 'bin'), { recursive: true })
  fs.mkdirSync(path.join(movedPlugin, 'skills', 'handoff'), { recursive: true })
  fs.writeFileSync(path.join(movedPlugin, 'skills', 'handoff', 'SKILL.md'), 'handoff skill')
  const installer = path.join(movedPlugin, 'bin', 'install-handoff.mjs')
  fs.copyFileSync(path.join(pluginRoot, 'bin', 'install-handoff.mjs'), installer)
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [installer, ...args], { cwd: root, env: { ...process.env, CLAUDE_CONFIG_DIR: home }, encoding: 'utf8', shell: false }))
  const installed = run()
  assert.equal(installed.status, 'installed')
  assert.equal(installed.path, path.join(home, 'commands', 'handoff.md'))
  const command = fs.readFileSync(installed.path, 'utf8')
  assert.ok(command.includes(JSON.stringify(path.join(fs.realpathSync(movedPlugin), 'skills', 'handoff', 'SKILL.md').replaceAll('\\', '/'))))
  assert.match(command, /\$ARGUMENTS/)
  assert.equal(run().status, 'unchanged')
  // Checking/removing the owned alias remains possible if the referenced skill was removed.
  fs.unlinkSync(path.join(movedPlugin, 'skills', 'handoff', 'SKILL.md'))
  assert.equal(run('--status').status, 'installed')
  assert.equal(run('--uninstall').status, 'removed')
  assert.equal(fs.existsSync(installed.path), false)
})

test('status and uninstall do not need a plugin payload or create an absent config directory', t => {
  const { root, home } = fixture(t)
  const missingPlugin = path.join(root, 'missing-plugin')
  assert.equal(installHandoffAlias({ claudeHome: home, pluginRoot: missingPlugin, action: 'status' }).status, 'absent')
  assert.equal(installHandoffAlias({ claudeHome: home, pluginRoot: missingPlugin, action: 'uninstall' }).status, 'removed')
  assert.equal(fs.existsSync(home), false)
})
test('diagnostics distinguish routing IDs from display names without guessing a replacement', () => {
  const settings = { model: 'opus', env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'provider-model-a', ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'provider-model-b', ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-small', ANTHROPIC_AUTH_TOKEN: 'private-auth-secret' } }
  const before = JSON.stringify(settings)
  const result = analyzeModelConfig({ settings, env: { ANTHROPIC_API_KEY: 'private-api-secret' } })
  assert.equal(result.selectedModelId, 'provider-model-a')
  assert.equal(result.families.find(x => x.family === 'opus').displayName, 'provider-model-b')
  assert.ok(result.findings.some(x => x.code === 'display-name-is-not-route'))
  assert.equal(result.classifier.sonnetDefaultModelId, 'provider-small')
  assert.equal(result.classifier.explicitModelId, null)
  assert.doesNotMatch(JSON.stringify(result), /private-auth-secret|private-api-secret|ANTHROPIC_AUTH_TOKEN/)
  assert.equal(JSON.stringify(settings), before)
})
test('explicit main and classifier models stay independent and unknown providers are preserved', () => {
  const result = analyzeModelConfig({ selectedModel: 'custom-main-v2', settings: { model: 'opus', env: { CLAUDE_CODE_AUTO_MODE_MODEL: 'custom-approval-v1', CLAUDE_CODE_SUBAGENT_MODEL: 'custom-worker-v1' } } })
  assert.equal(result.selectedModelId, 'custom-main-v2')
  assert.equal(result.classifier.explicitModelId, 'custom-approval-v1')
  assert.equal(result.subagentModelId, 'custom-worker-v1')
  assert.equal(analyzeModelConfig({ settings: { model: 'opusplan' } }).selectedModelId, null)
  assert.equal(analyzeModelConfig({ settings: { model: 'opus[1m]' } }).selectedModelId, null)
})
test('settings diagnosis reads explicitly scoped files and reports malformed config without echoing it', t => {
  const { root, home } = fixture(t)
  fs.mkdirSync(home)
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ model: 'opus', env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'user-model', ANTHROPIC_API_KEY: 'secret-user-key' } }))
  const cwd = path.join(root, 'project')
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'project-model' } }))
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), '{secret-malformed-api-key')
  const before = fs.readFileSync(path.join(home, 'settings.json'))
  const report = diagnoseModelConfig({ claudeHome: home, cwd, env: {} })
  assert.equal(report.selectedModelId, 'project-model')
  assert.equal(report.sources.length, 2)
  assert.equal(report.warnings.length, 1)
  assert.doesNotMatch(JSON.stringify(report), /secret-user-key|secret-malformed-api-key/)
  assert.deepEqual(fs.readFileSync(path.join(home, 'settings.json')), before)
})
test('session title capability detection only calls help and handles older or unavailable CLIs', () => {
  assert.equal(supportsSessionName('claude', (command, args, options) => {
    assert.equal(command, 'claude'); assert.deepEqual(args, ['--help']); assert.equal(options.shell, false)
    return { status: 0, stdout: '  -n, --name <name>  Set a display name' }
  }), true)
  assert.equal(supportsSessionName('claude', () => ({ status: 0, stdout: '--model <model>' })), false)
  assert.equal(supportsSessionName('claude', () => ({ status: 1, stdout: '--name <name>' })), false)
  assert.equal(supportsSessionName('claude', () => { throw new Error('unavailable') }), false)
})
