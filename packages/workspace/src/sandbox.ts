/**
 * Path confinement guards and optional process sandboxing wrappers
 * (`none` | `ulimit` | `bwrap` | `docker`) for Nyx OS weapons and sandboxed Teammates.
 * @module @nyx-os/workspace/sandbox
 */

import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export type SandboxMode = 'none' | 'ulimit' | 'bwrap' | 'docker'
export type PathConfinementMode = 'open' | 'workspace'

export interface SandboxWrapOptions {
  /** Also isolate the network namespace in `bwrap` (`--unshare-net`). */
  readonly unshareNet?: boolean
}

const FORBIDDEN_PATH_PATTERNS: readonly RegExp[] = [
  /\.master\.key$/i,
  /vault\.enc\.json$/i,
  // Her owner's sign-in: password hash, recovery codes and device keys.
  /\/auth\.sqlite(?:-wal|-shm|-journal)?$/i,
  /^\/etc\/shadow$/i,
  /\/\.ssh\/id_(?:rsa|ed25519|ecdsa|dsa)$/i,
]

/**
 * Resolve symlinks safely even when the leaf file does not exist yet by walking
 * up to the nearest existing ancestor directory and joining the remaining segments.
 */
function resolveRealPath(targetPath: string): string {
  const absolute = resolve(targetPath)
  if (existsSync(absolute)) {
    try {
      return realpathSync(absolute)
    } catch {
      return absolute
    }
  }
  const missingSegments: string[] = []
  let cursor = absolute
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    missingSegments.unshift(cursor.slice(parent.length).replace(/^[/\\]+/, ''))
    cursor = parent
  }
  try {
    const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor
    return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase
  } catch {
    return absolute
  }
}

export function assertSafeFilePath(
  resolvedPath: string,
  workspaceRoot: string,
  confinementMode: PathConfinementMode = 'open',
): string {
  const normalized = resolve(resolvedPath)
  const realTarget = resolveRealPath(normalized)
  for (const candidate of [normalized, realTarget]) {
    for (const pat of FORBIDDEN_PATH_PATTERNS) {
      if (pat.test(candidate)) {
        throw new Error(`Sandbox guard blocked access to sensitive file "${normalized}".`)
      }
    }
  }
  if (confinementMode === 'workspace') {
    const root = resolveRealPath(workspaceRoot)
    const rel = relative(root, realTarget)
    if (rel.startsWith('..') || rel.startsWith('/')) {
      throw new Error(`Sandbox workspace confinement blocked path "${normalized}" outside "${root}".`)
    }
  }
  return realTarget
}

/**
 * Build login-shell arguments that preserve PATH from login profiles while explicitly
 * returning to the validated working directory afterwards (immune to profile `cd`).
 */
export function buildLoginShellArgs(targetDir: string, command: string, prefix = ''): string[] {
  const body = prefix === '' ? 'cd -- "$1" || exit 1; eval "$2"' : `cd -- "$1" || exit 1; ${prefix}; eval "$2"`
  return ['-lc', body, '--', targetDir, command]
}

export function wrapSandboxedCommand(
  mode: SandboxMode,
  command: string,
  workspaceRoot: string,
  options: SandboxWrapOptions = {},
): { readonly file: string; readonly args: string[] } {
  const root = resolveRealPath(workspaceRoot)
  if (mode === 'ulimit') {
    return {
      file: 'bash',
      args: buildLoginShellArgs(root, command, 'ulimit -v 1048576 2>/dev/null || true; ulimit -f 262144 2>/dev/null || true'),
    }
  }
  if (mode === 'bwrap') {
    return {
      file: 'bwrap',
      args: [
        '--ro-bind', '/usr', '/usr',
        '--ro-bind', '/bin', '/bin',
        '--ro-bind', '/lib', '/lib',
        '--ro-bind', '/lib64', '/lib64',
        '--bind', root, root,
        '--proc', '/proc',
        '--dev', '/dev',
        '--chdir', root,
        '--unshare-pid',
        '--die-with-parent',
        '--new-session',
        ...(options.unshareNet === true ? ['--unshare-net'] : []),
        'bash', ...buildLoginShellArgs(root, command),
      ],
    }
  }
  if (mode === 'docker') {
    return {
      file: 'docker',
      args: [
        'run', '--rm',
        '--network', 'none',
        '--memory', '512m',
        '--cpus', '1',
        '-v', `${root}:/work`,
        '-w', '/work',
        process.env.NYX_SANDBOX_IMAGE ?? 'node:24-alpine',
        'sh', ...buildLoginShellArgs('/work', command),
      ],
    }
  }
  return { file: 'bash', args: buildLoginShellArgs(root, command) }
}

const SECRET_ENV_PATTERN = /^(NYX_AUTH_TOKEN|NYX_SHARE_SECRET|NYX_VAULT_.*|SOVEREIGN_.*_(SECRET|KEY|TOKEN)|.*_(API_KEY|PRIVATE_KEY|ACCESS_KEY|SECRET_KEY|MASTER_KEY|PRIVATE_JWK|TOKEN|PASSWORD|PASSWD)|.*_SECRET(_.*)?)$/i

/** Return a shallow copy of process env with Vault, auth, and provider secrets scrubbed for child shells. */
export function buildSanitizedChildEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue
    if (SECRET_ENV_PATTERN.test(k)) continue
    clean[k] = v
  }
  return clean
}
