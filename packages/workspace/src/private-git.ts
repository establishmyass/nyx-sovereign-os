/**
 * Git for a repository of Nyx's own, such as the history of her memory. Nobody else's settings, hooks or helpers count
 * there, and it reaches no other computer.
 * @module @nyx-os/workspace/private-git
 */

import { spawn } from 'node:child_process'
import { devNull } from 'node:os'
import { join } from 'node:path'

const LONGEST_MS = 120_000
const APART = Object.entries({
  'core.hooksPath': devNull, 'core.attributesFile': devNull, 'core.fsmonitor': 'false', 'core.quotePath': 'false', 'credential.helper': '', 'protocol.allow': 'never',
  'gc.autoDetach': 'false', 'maintenance.auto': 'false', 'log.showSignature': 'false', 'safe.directory': '*',
}).flatMap(([name, value]) => ['-c', `${name}=${value}`])

export type PrivateGit = (args: readonly string[], options?: { readonly input?: string | Buffer, readonly repository?: string }) => Promise<Buffer>

/** @param folder where the files are. The repository is `.git` in it, unless a call names another one. */
export function privateGit(folder: string): PrivateGit {
  return (args, { input = '', repository = join(folder, '.git') } = {}) => new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-pager', ...APART, ...args], {
      cwd: folder,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: LONGEST_MS,
      killSignal: 'SIGKILL',
      // Nothing of hers goes along: Git needs none of her keys.
      env: {
        PATH: process.env.PATH, ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }), LC_ALL: 'C',
        GIT_DIR: repository, GIT_WORK_TREE: folder, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      },
    })
    const [out, err]: [Buffer[], Buffer[]] = [[], []]
    child.stdout.on('data', (chunk: Buffer) => { out.push(chunk) })
    child.stderr.on('data', (chunk: Buffer) => { err.push(chunk) })
    child.on('error', reject)
    // It can end before it has read everything. Why, its own words say.
    child.stdin.on('error', () => undefined)
    child.on('close', (code, signal) => {
      if (code === 0) resolve(Buffer.concat(out))
      else reject(new Error(`git ${args[0] ?? ''}: ${Buffer.concat(err).toString('utf8').trim().slice(0, 500) || `it ended with ${String(code ?? signal)}`}`))
    })
    child.stdin.end(input)
  })
}
