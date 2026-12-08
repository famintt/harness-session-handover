import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = relative => JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
const version = json('package.json').version;
assert.match(version, /^\d+\.\d+\.\d+$/);
const versions = [
  ['platforms/codex/plugin.json', item => item.version],
  ['platforms/claude-code/.claude-plugin/plugin.json', item => item.version],
  ['platforms/dsh/package.json', item => item.version],
  ['.claude-plugin/marketplace.json', item => item.metadata.version],
];
for (const [file, value] of versions) assert.equal(value(json(file)), version, `${file} version`);
const marketplace = json('.claude-plugin/marketplace.json');
for (const plugin of marketplace.plugins) {
  assert.equal(plugin.version, version);
  assert.ok(existsSync(path.join(root, plugin.source, '.claude-plugin/plugin.json')), 'Marketplace source must exist');
}
const codexMarket = json('.agents/plugins/marketplace.json');
for (const plugin of codexMarket.plugins) {
  assert.equal(plugin.source.source, 'local');
  assert.ok(existsSync(path.join(root, plugin.source.path, 'plugin.json')), 'Codex marketplace source must exist');
}
const codexLocalMarket = json('platforms/codex/.agents/plugins/marketplace.json');
for (const plugin of codexLocalMarket.plugins) {
  assert.equal(plugin.source.source, 'local');
  assert.ok(existsSync(path.join(root, 'platforms/codex', plugin.source.path, 'plugin.json')), 'Codex ZIP marketplace source must exist');
}
const claudeLocalMarket = json('platforms/claude-code/.claude-plugin/marketplace.json');
for (const plugin of claudeLocalMarket.plugins) {
  assert.equal(plugin.version, version, 'Claude ZIP marketplace plugin version');
  assert.ok(existsSync(path.join(root, 'platforms/claude-code', plugin.source, '.claude-plugin/plugin.json')), 'Claude ZIP marketplace source must exist');
}
assert.ok(existsSync(path.join(root, 'docs/releases', `v${version}.md`)), 'Missing release notes');
assert.ok(json('platforms/codex/mcp.json').mcpServers.session_handoff);
const dsh = json('platforms/dsh/package.json');
for (const target of [dsh.dsh.bundle.patch, ...Object.values(dsh.exports).filter(value => !value.includes('*')), ...Object.values(dsh.bin)]) {
  assert.ok(existsSync(path.join(root, 'platforms/dsh', target)), `Missing DSH export ${target}`);
}
function* files(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`Symlink not allowed: ${entry.name}`);
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* files(file);
    else yield file;
  }
}
let count = 0;
for (const file of [...files(path.join(root, 'platforms')), ...files(path.join(root, 'scripts'))]) {
  if (file.endsWith('.json')) JSON.parse(readFileSync(file, 'utf8'));
  if (/\.(m?js)$/.test(file)) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    count++;
  }
}
console.log(`Validated manifests, exports and syntax of ${count} JavaScript files for v${version}.`);
