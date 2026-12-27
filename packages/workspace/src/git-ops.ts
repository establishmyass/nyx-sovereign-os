/**
 * Looks at a Git repository and commits in it. A commit with a key in it is refused.
 * @module @nyx-os/workspace/git-ops
 */

import { execFile } from 'node:child_process'
import { devNull } from 'node:os'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { detectEmbeddedSecret } from '@nyx-os/memory'
import { assertSafeFilePath } from './sandbox.ts'

const execFileAsync = promisify(execFile)
const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,80}$/

// Looking at a repository needs no project hooks, network, credentials or signature helpers.
// Branch changes and commits still follow the owner's command policy, including their normal commit hooks.
const READ_OPTIONS = Object.entries({
  'core.fsmonitor': 'false', 'core.hooksPath': devNull, 'core.pager': 'cat', 'core.sshCommand': 'false',
  'credential.helper': '', 'protocol.allow': 'never', 'protocol.ext.allow': 'never', 'submodule.recurse': 'false',
  'log.showSignature': 'false', 'maintenance.auto': 'false', 'gc.auto': '0',
}).flatMap(([name, value]) => ['-c', `${name}=${value}`])

async function runGit(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  // Git also takes a plain folder with the right files in it for a repository, and starts the programs that its config
  // names. She can write such a folder without a question, so only a real `.git` counts.
  const reads = ['status', 'diff', 'log', 'branch', 'config'].includes(args[0] ?? '')
  const { stdout } = await execFileAsync('git', ['--no-pager', '-c', 'safe.bareRepository=explicit', ...(reads ? READ_OPTIONS : []), ...args], {
    cwd,
    env: reads ? {
      PATH: env.PATH, SystemRoot: env.SystemRoot, LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
      GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
    } : env,
    timeout: 20_000,
    maxBuffer: 1_048_576,
    ...(signal === undefined ? {} : { signal }),
  })
  return stdout
}

export async function doGit(cwd: string, args: Readonly<Record<string, unknown>>, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<unknown> {
  const git = (...list: string[]): Promise<string> => runGit(cwd, list, env, signal)
  const op = String(args.op ?? 'status')
  try {
    if (op === 'status' || op === 'diff') {
      // Filter names are arbitrary, so overriding a few known names cannot disable them all.
      const names = await git('config', '--name-only', '--includes', '--null', '--list')
      if (names.split('\0').some(name => /^filter\..+\.(?:clean|smudge|process)$/i.test(name))) {
        return { ok: false, op, error: 'This repository uses external file filters. Inspect it with an approved shell command.' }
      }
    }
    if (op === 'status') {
      const out = await git('status', '--short', '--branch', '--ignore-submodules=all')
      return { ok: true, op, cwd, output: out.slice(0, 32_768) }
    }
    if (op === 'diff') {
      const diffArgs = args.staged === true ? ['diff', '--cached'] : ['diff']
      const out = await git(...diffArgs, '--no-ext-diff', '--no-textconv', '--ignore-submodules=all')
      return { ok: true, op, staged: args.staged === true, output: out.slice(0, 65_536) }
    }
    if (op === 'log') {
      const limit = Math.max(1, Math.min(50, Math.floor(Number(args.limit ?? 10))))
      const out = await git('log', '-n', String(limit), '--oneline', '--decorate', '--no-ext-diff', '--no-textconv')
      return { ok: true, op, limit, output: out.trim() }
    }
    if (op === 'branch') {
      const branchName = typeof args.branch === 'string' && args.branch.trim().length > 0 ? args.branch.trim() : undefined
      if (branchName === undefined) {
        const out = await git('branch', '--list', '--verbose')
        return { ok: true, op, output: out.trim() }
      }
      if (branchName.startsWith('-') || !BRANCH_NAME_RE.test(branchName) || branchName.includes('..')) {
        return { ok: false, op, error: `Invalid branch name "${branchName}".` }
      }
      const out = await git('checkout', '-B', branchName)
      return { ok: true, op, branch: branchName, output: out.trim() }
    }
    if (op === 'commit') {
      const message = typeof args.message === 'string' ? args.message.trim() : ''
      if (message.length === 0) {
        return { ok: false, op, error: 'git_ops commit requires a non-empty commit message.' }
      }
      const msgSecret = detectEmbeddedSecret(message)
      if (msgSecret !== undefined) {
        return {
          ok: false,
          op,
          blockedBySecretGuard: true,
          error: `Pre-commit secret guard blocked commit: detected ${msgSecret} in commit message.`,
        }
      }
      const requestedFiles = Array.isArray(args.files) ? args.files.map(String).filter(Boolean) : []
      if (requestedFiles.length > 0) {
        const safeFiles: string[] = []
        for (const f of requestedFiles) {
          if (f.startsWith('-')) {
            return { ok: false, op, error: `Refusing unsafe file path "${f}".` }
          }
          safeFiles.push(assertSafeFilePath(resolve(cwd, f), cwd, { isConfined: true }))
        }
        await git('add', '--', ...safeFiles)
      }
      const stagedDiff = await git('diff', '--cached', '--no-ext-diff', '--no-textconv')
      const addedLines = stagedDiff
        .split(/\r?\n/)
        .filter(line => line.startsWith('+') && !line.startsWith('+++ '))
        .map(line => line.slice(1))
        .join('\n')
      const diffSecret = detectEmbeddedSecret(addedLines)
      if (diffSecret !== undefined) {
        if (requestedFiles.length > 0) {
          await git('reset', '--quiet').catch(() => '')
        }
        return {
          ok: false,
          op,
          blockedBySecretGuard: true,
          error: `Pre-commit secret guard blocked commit: detected ${diffSecret} in staged changes.`,
        }
      }
      const out = await git('commit', '-m', message)
      return { ok: true, op, output: out.trim() }
    }
    return { ok: false, op, error: `Unsupported git_ops op "${op}".` }
  } catch (error) {
    const err = error as { stderr?: string; stdout?: string; message?: string }
    return {
      ok: false,
      op,
      error: (err.stderr || err.stdout || err.message || String(error)).slice(0, 4096),
    }
  }
}
