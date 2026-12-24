/**
 * Native zero-shell-interpolation Git weapon (`git_ops`) with a pre-commit secret firewall.
 * @module @nyx-os/agent/weapons/git-ops
 */

import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { defineTool, type NyxTool } from '@nyx-os/kernel'
import { detectEmbeddedSecret } from '@nyx-os/memory'
import { assertSafeFilePath, buildSanitizedChildEnv, type PathConfinementMode } from './sandbox.ts'

const execFileAsync = promisify(execFile)
const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,80}$/

export interface GitOpsContext {
  readonly workspaceRoot: string
  readonly confinementMode?: PathConfinementMode
}

async function runGit(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  // Git also takes a plain folder with the right files in it for a repository, and starts the programs that its config
  // names. She can write such a folder without a question, so only a real `.git` counts.
  const { stdout } = await execFileAsync('git', ['-c', 'safe.bareRepository=explicit', ...args], {
    cwd,
    env: buildSanitizedChildEnv(process.env),
    timeout: 20_000,
    maxBuffer: 1_048_576,
    ...(signal === undefined ? {} : { signal }),
  })
  return stdout
}

export function createGitOpsTool(ctx: GitOpsContext): NyxTool {
  const confinementMode: PathConfinementMode = ctx.confinementMode ?? 'open'

  const resolveCwd = (rawCwd: unknown): string => {
    const p = typeof rawCwd === 'string' && rawCwd.trim().length > 0 ? rawCwd.trim() : '.'
    const target = p.startsWith('/') ? resolve(p) : resolve(ctx.workspaceRoot, p)
    return assertSafeFilePath(target, ctx.workspaceRoot, confinementMode)
  }

  return defineTool({
    name: 'git_ops',
    description: 'Look at a Git repository or commit in it: status, diff, log, branch, commit. A commit with a key or password in it is refused.',
    parameters: {
      op: { type: 'string', required: true, enum: ['status', 'diff', 'log', 'branch', 'commit'] },
      cwd: { type: 'string' },
      staged: { type: 'boolean' },
      limit: { type: 'integer' },
      branch: { type: 'string' },
      files: { type: 'array', items: { type: 'string' } },
      message: { type: 'string' },
    },
    execute: async (args, callCtx) => {
      const op = String(args.op ?? 'status')
      const cwd = resolveCwd(args.cwd)

      try {
        if (op === 'status') {
          const out = await runGit(cwd, ['status', '--short', '--branch'], callCtx.signal)
          return { ok: true, op, cwd, output: out.slice(0, 32_768) }
        }
        if (op === 'diff') {
          const diffArgs = args.staged === true ? ['diff', '--cached'] : ['diff']
          const out = await runGit(cwd, diffArgs, callCtx.signal)
          return { ok: true, op, staged: args.staged === true, output: out.slice(0, 65_536) }
        }
        if (op === 'log') {
          const limit = Math.max(1, Math.min(50, Math.floor(Number(args.limit ?? 10))))
          const out = await runGit(cwd, ['log', `-n`, String(limit), '--oneline', '--decorate'], callCtx.signal)
          return { ok: true, op, limit, output: out.trim() }
        }
        if (op === 'branch') {
          const branchName = typeof args.branch === 'string' && args.branch.trim().length > 0 ? args.branch.trim() : undefined
          if (branchName === undefined) {
            const out = await runGit(cwd, ['branch', '--list', '--verbose'], callCtx.signal)
            return { ok: true, op, output: out.trim() }
          }
          if (branchName.startsWith('-') || !BRANCH_NAME_RE.test(branchName) || branchName.includes('..')) {
            return { ok: false, op, error: `Invalid branch name "${branchName}".` }
          }
          const out = await runGit(cwd, ['checkout', '-B', branchName], callCtx.signal)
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
              safeFiles.push(assertSafeFilePath(resolve(cwd, f), cwd, 'workspace'))
            }
            await runGit(cwd, ['add', '--', ...safeFiles], callCtx.signal)
          }
          const stagedDiff = await runGit(cwd, ['diff', '--cached'], callCtx.signal)
          const addedLines = stagedDiff
            .split(/\r?\n/)
            .filter(line => line.startsWith('+') && !line.startsWith('+++ '))
            .map(line => line.slice(1))
            .join('\n')
          const diffSecret = detectEmbeddedSecret(addedLines)
          if (diffSecret !== undefined) {
            if (requestedFiles.length > 0) {
              await runGit(cwd, ['reset', '--quiet'], callCtx.signal).catch(() => '')
            }
            return {
              ok: false,
              op,
              blockedBySecretGuard: true,
              error: `Pre-commit secret guard blocked commit: detected ${diffSecret} in staged changes.`,
            }
          }
          const out = await runGit(cwd, ['commit', '-m', message], callCtx.signal)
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
    },
  })
}
