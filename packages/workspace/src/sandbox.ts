/**
 * Path confinement guards and optional process sandboxing wrappers
 * (`none` | `ulimit` | `bwrap` | `docker`) for Nyx OS weapons and sandboxed Teammates.
 * @module @nyx-os/workspace/sandbox
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'

export type SandboxMode = 'none' | 'ulimit' | 'bwrap' | 'docker'
export type PathConfinementMode = 'open' | 'workspace'

export interface SandboxWrapOptions {
  /** Also isolate the network namespace in `bwrap` (`--unshare-net`). */
  readonly unshareNet?: boolean
  /** Optional working directory inside `workspaceRoot` (defaults to `workspaceRoot`). */
  readonly workingDir?: string
}

const MAX_SYMLINK_HOPS = 32

const FORBIDDEN_PATH_PATTERNS: readonly RegExp[] = [
  /\.master\.key$/i,
  /(?:^|\/)\.old-keys$/i,
  /vault\.enc\.json$/i,
  // Her owner's sign-in, audit ledger, and approval store.
  /(?:^|\/)auth\.sqlite(?:-wal|-shm|-journal)?$/i,
  /(?:^|\/)sentinel-audit\.sqlite(?:-wal|-shm|-journal)?$/i,
  /(?:^|\/)approvals\.sqlite(?:-wal|-shm|-journal)?$/i,
  /(?:^|\/)\.nyx\/settings\.json$/i,
  /^\/etc\/shadow$/i,
  /^\/proc\/(?:self|\d+)\/environ$/i,
  /(?:^|\/)\.ssh\/(?:id_(?:rsa|ed25519|ecdsa|dsa)|authorized_keys)$/i,
]

/**
 * Her memory stands in files. She changes it only through her tools for that, which know who of the family may see what,
 * and ask before outside text gets in.
 */
const herMemory = (): string => join(process.env.NYX_HOME ?? process.env.SOVEREIGN_HOME ?? join(homedir(), '.nyx-os'), 'memory')

function isOutsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

/**
 * Resolve symlinks safely even when the leaf file or intermediate symlink target does not exist yet
 * by inspecting entries with `lstatSync` (without following symlinks) and recursively resolving
 * symlink targets relative to their physical parent directory. Fails closed on symlink loops or I/O errors.
 */
function resolveRealPath(targetPath: string, depth = 0): string {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new Error(`Sandbox guard blocked path "${targetPath}": too many symlink hops.`)
  }
  const absolute = resolve(targetPath)
  const missingSegments: string[] = []
  let cursor = absolute
  let stat = lstatSync(cursor, { throwIfNoEntry: false })
  while (stat === undefined) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    missingSegments.unshift(cursor.slice(parent.length).replace(/^[/\\]+/, ''))
    cursor = parent
    stat = lstatSync(cursor, { throwIfNoEntry: false })
  }
  if (stat === undefined) {
    return absolute
  }
  if (stat.isSymbolicLink()) {
    const linkTarget = readlinkSync(cursor)
    const physicalParent = realpathSync(dirname(cursor))
    const resolvedLink = resolve(physicalParent, linkTarget)
    const nextTarget = missingSegments.length > 0 ? join(resolvedLink, ...missingSegments) : resolvedLink
    return resolveRealPath(nextTarget, depth + 1)
  }
  const realBase = realpathSync(cursor)
  return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase
}

export function assertSafeFilePath(
  resolvedPath: string,
  workspaceRoot: string,
  confinementMode: PathConfinementMode = 'open',
): string {
  const normalized = resolve(resolvedPath)
  const realTarget = resolveRealPath(normalized)
  const memory = [resolve(herMemory()), resolveRealPath(herMemory())]
  for (const candidate of [normalized, realTarget]) {
    if (memory.some(folder => !isOutsideRoot(folder, candidate))) throw new Error(`Sandbox guard blocked access to "${normalized}". Your memory is there, and only your memory tools change it.`)
    const unixCandidate = candidate.replaceAll('\\', '/')
    for (const pat of FORBIDDEN_PATH_PATTERNS) {
      if (pat.test(unixCandidate)) {
        throw new Error(`Sandbox guard blocked access to sensitive file "${normalized}".`)
      }
    }
  }
  if (confinementMode === 'workspace') {
    const root = resolveRealPath(workspaceRoot)
    if (isOutsideRoot(root, realTarget)) {
      throw new Error(`Sandbox workspace confinement blocked path "${normalized}" outside "${root}".`)
    }
  }
  return realTarget
}

/**
 * Build login-shell arguments that preserve PATH from login profiles while explicitly
 * returning to the validated working directory afterwards (immune to profile `cd`).
 * Execs a non-login shell for the user command so `~/.bash_logout` (e.g. `clear_console`
 * under `SHLVL=1` + `set -e`) cannot corrupt `exit 0` and positional `$1`/`$2` do not leak.
 */
export function buildLoginShellArgs(targetDir: string, command: string, prefix = ''): string[] {
  const body = prefix === '' ? 'cd -- "$1" || exit 1; exec "${BASH:-sh}" -c "$2"' : `cd -- "$1" || exit 1; ${prefix}; exec "\${BASH:-sh}" -c "$2"`
  return ['-lc', body, '--', targetDir, command]
}

export function wrapSandboxedCommand(
  mode: SandboxMode,
  command: string,
  workspaceRoot: string,
  options: SandboxWrapOptions = {},
): { readonly file: string; readonly args: string[] } {
  const root = resolveRealPath(workspaceRoot)
  const workDir = options.workingDir !== undefined ? resolveRealPath(options.workingDir) : root
  if ((mode === 'bwrap' || mode === 'docker') && isOutsideRoot(root, workDir)) {
    throw new Error(`Sandbox working directory "${workDir}" must stay inside workspace root "${root}".`)
  }
  if (mode === 'ulimit') {
    return {
      file: 'bash',
      args: buildLoginShellArgs(workDir, command, 'ulimit -v 1048576 2>/dev/null || true; ulimit -f 262144 2>/dev/null || true'),
    }
  }
  if (mode === 'bwrap') {
    return {
      file: 'bwrap',
      args: [
        '--ro-bind', '/usr', '/usr',
        '--ro-bind', '/bin', '/bin',
        '--ro-bind', '/lib', '/lib',
        '--ro-bind-try', '/lib64', '/lib64',
        '--bind', root, root,
        '--proc', '/proc',
        '--dev', '/dev',
        '--chdir', workDir,
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
        '--unshare-cgroup',
        '--cap-drop', 'ALL',
        '--die-with-parent',
        '--new-session',
        ...(options.unshareNet === true ? ['--unshare-net'] : []),
        'bash', ...buildLoginShellArgs(workDir, command),
      ],
    }
  }
  if (mode === 'docker') {
    const rel = relative(root, workDir).replaceAll('\\', '/')
    const containerWorkDir = rel === '' ? '/work' : posix.join('/work', rel)
    return {
      file: 'docker',
      args: [
        'run', '--rm',
        '--network', 'none',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges:true',
        '--pids-limit=256',
        '--memory', '512m',
        '--cpus', '1',
        '-v', `${root}:/work`,
        '-w', containerWorkDir,
        process.env.NYX_SANDBOX_IMAGE ?? 'node:24-alpine',
        'sh', ...buildLoginShellArgs(containerWorkDir, command),
      ],
    }
  }
  return { file: 'bash', args: buildLoginShellArgs(workDir, command) }
}

const SECRET_ENV_PATTERN = /^(NYX_AUTH_TOKEN|NYX_SHARE_SECRET|NYX_BACKUP_PASSPHRASE|NYX_MASTER_KEY|NYX_VAULT_.*|SOVEREIGN_.*_(SECRET|KEY|TOKEN)|AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)|SSH_AUTH_SOCK|DATABASE_URL|.*_(API_KEY|PRIVATE_KEY|ACCESS_KEY|SECRET_KEY|MASTER_KEY|SIGNING_KEY|ENCRYPTION_KEY|PRIVATE_JWK|TOKEN|PASSWORD|PASSWD|PASSPHRASE|WEBHOOK|WEBHOOK_URL|CREDENTIAL|CREDENTIALS)|.*_SECRET(_.*)?)$/i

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
