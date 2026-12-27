/**
 * Which files no tool of hers opens, and what her programs see of the settings of this computer.
 * @module @nyx-os/workspace/sandbox
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const MAX_SYMLINK_HOPS = 32

const FORBIDDEN_PATH_PATTERNS: readonly RegExp[] = [
  /\.master\.(?:key|salt)$/i,
  /(?:^|\/)\.old-keys$/i,
  /vault\.enc\.json$/i,
  // Her owner's sign-in, audit ledger, and approval store.
  /(?:^|\/)auth\.sqlite(?:-wal|-shm|-journal)?$/i,
  /(?:^|\/)sentinel-audit\.sqlite(?:-wal|-shm|-journal)?$/i,
  /(?:^|\/)approvals\.sqlite(?:-wal|-shm|-journal)?$/i,
  /(?:^|\/)\.nyx-os\/(?:settings\.json|state(?:\/.*)?)$/i,
  /^\/etc\/shadow$/i,
  /^\/proc\/(?:self|thread-self|\d+)(?:\/task\/\d+)?\/environ$/i,
  /(?:^|\/)\.ssh\/(?:id_(?:rsa|ed25519|ecdsa|dsa)|authorized_keys)$/i,
]

export function isOutsideRoot(root: string, target: string): boolean {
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

export interface PathLimits {
  /** Nothing outside of the workspace, also through a link. */
  readonly isConfined?: boolean
  /** Folders that hold her memory, her keys and the owner's sign-in. Her workspace may lie in one of them. */
  readonly hidden?: readonly string[]
}

export function assertSafeFilePath(resolvedPath: string, workspaceRoot: string, { isConfined = false, hidden = [] }: PathLimits = {}): string {
  const normalized = resolve(resolvedPath)
  const realTarget = resolveRealPath(normalized)
  for (const candidate of [normalized, realTarget]) {
    const unixCandidate = candidate.replaceAll('\\', '/')
    for (const pat of FORBIDDEN_PATH_PATTERNS) {
      if (pat.test(unixCandidate)) {
        throw new Error(`Sandbox guard blocked access to sensitive file "${normalized}".`)
      }
    }
  }
  const root = resolveRealPath(workspaceRoot)
  if (isConfined && isOutsideRoot(root, realTarget)) {
    throw new Error(`Sandbox workspace confinement blocked path "${normalized}" outside "${root}".`)
  }
  for (const folder of hidden.map(item => resolveRealPath(item))) {
    const isHers = !isOutsideRoot(folder, root) && !isOutsideRoot(root, realTarget)
    if (!isOutsideRoot(folder, realTarget) && !isHers) throw new Error(`"${normalized}" lies where Nyx keeps her memory, her keys and the owner's sign-in. No tool opens that, and only your memory tools change what you remember.`)
  }
  return realTarget
}

/**
 * Build login-shell arguments that preserve PATH from login profiles while explicitly
 * returning to the validated working directory afterwards (immune to profile `cd`).
 * Execs a non-login shell for the user command so `~/.bash_logout` (e.g. `clear_console`
 * under `SHLVL=1` + `set -e`) cannot corrupt `exit 0` and positional `$1`/`$2` do not leak.
 */
export function buildLoginShellArgs(targetDir: string, command: string): string[] {
  return ['-lc', 'cd -- "$1" || exit 1; exec "${BASH:-sh}" -c "$2"', '--', targetDir, command]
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
