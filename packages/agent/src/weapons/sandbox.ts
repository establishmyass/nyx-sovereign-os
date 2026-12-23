/**
 * Path confinement guards and optional process sandboxing wrappers
 * (`none` | `ulimit` | `bwrap` | `docker`) for Nyx OS weapons and sandboxed Teammates.
 * @module @nyx-os/agent/weapons/sandbox
 */

import { relative, resolve } from 'node:path'

export type SandboxMode = 'none' | 'ulimit' | 'bwrap' | 'docker'
export type PathConfinementMode = 'open' | 'workspace'

const FORBIDDEN_PATH_PATTERNS: readonly RegExp[] = [
  /\.master\.key$/i,
  /vault\.enc\.json$/i,
  /^\/etc\/shadow$/i,
  /\/\.ssh\/id_(?:rsa|ed25519|ecdsa|dsa)$/i,
]

export function assertSafeFilePath(
  resolvedPath: string,
  workspaceRoot: string,
  confinementMode: PathConfinementMode = 'open',
): string {
  const normalized = resolve(resolvedPath)
  for (const pat of FORBIDDEN_PATH_PATTERNS) {
    if (pat.test(normalized)) {
      throw new Error(`Sandbox guard blocked access to sensitive file "${normalized}".`)
    }
  }
  if (confinementMode === 'workspace') {
    const root = resolve(workspaceRoot)
    const rel = relative(root, normalized)
    if (rel.startsWith('..') || rel.startsWith('/')) {
      throw new Error(`Sandbox workspace confinement blocked path "${normalized}" outside "${root}".`)
    }
  }
  return normalized
}

export function wrapSandboxedCommand(
  mode: SandboxMode,
  command: string,
  workspaceRoot: string,
): { readonly file: string; readonly args: string[] } {
  const root = resolve(workspaceRoot)
  if (mode === 'ulimit') {
    return {
      file: 'bash',
      args: ['-lc', `ulimit -v 1048576 2>/dev/null || true; ulimit -f 262144 2>/dev/null || true; ${command}`],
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
        'bash', '-lc', command,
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
        'sh', '-lc', command,
      ],
    }
  }
  return { file: 'bash', args: ['-lc', command] }
}
