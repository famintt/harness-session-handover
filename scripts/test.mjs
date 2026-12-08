import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const selected = process.argv.slice(2);
const platforms = selected.length ? selected : ['codex', 'claude-code', 'dsh'];
for (const platform of platforms) {
  if (!['codex', 'claude-code', 'dsh'].includes(platform)) throw new Error(`Unknown platform: ${platform}`);
  const cwd = path.join(root, 'platforms', platform);
  const tests = readdirSync(path.join(cwd, 'tests')).filter(name => name.endsWith('.test.mjs')).sort();
  if (!tests.length) throw new Error(`No tests for ${platform}`);
  console.log(`\nTesting ${platform}`);
  const result = spawnSync(process.execPath, ['--test', ...tests.map(name => `tests/${name}`)], { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status || 1;
}
