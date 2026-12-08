import { spawnSync } from 'node:child_process'

/** Only inspect CLI help; never start a model request to detect an option. */
export function supportsSessionName(executable, probe = spawnSync) {
  try {
    const result = probe(executable, ['--help'], { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true, shell: false })
    return result.status === 0 && /(?:^|\s)--name\s+<name>/.test(result.stdout ?? '')
  } catch { return false }
}
