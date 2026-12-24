/**
 * The files in her workspace, for the owner to look at and take away.
 * @module @nyx-os/agent/workspace-files
 */

import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

export interface WorkspaceFile {
  readonly path: string
  readonly size: number
  readonly changedAt: number
}

const SKIP = new Set(['node_modules', '__pycache__', 'dist', 'build', 'target', 'venv'])
const MAX_LOOKED_AT = 20_000

/** The files that changed last. Hidden folders and folders full of parts of a program are left out. */
export function listWorkspaceFiles(root: string, limit: number = 100): WorkspaceFile[] {
  const found: WorkspaceFile[] = []
  const folders = [root]
  let looked = 0
  for (let folder = folders.shift(); folder !== undefined && looked < MAX_LOOKED_AT; folder = folders.shift()) {
    let entries
    try { entries = readdirSync(folder, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      looked += 1
      if (entry.name.startsWith('.')) continue
      const path = join(folder, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name)) folders.push(path)
      } else if (entry.isFile()) {
        try {
          const { size, mtimeMs } = lstatSync(path)
          found.push({ path: relative(root, path).split(sep).join('/'), size, changedAt: Math.round(mtimeMs) })
        } catch { /* it went away meanwhile */ }
      }
    }
  }
  return found.sort((a, b) => b.changedAt - a.changedAt).slice(0, limit)
}

/** Where a file really is, or undefined when it lies outside, is hidden, or isn't there. A link that leads outside doesn't count. */
export function findWorkspaceFile(root: string, path: string): { readonly path: string, readonly size: number } | undefined {
  try {
    const base = realpathSync(root)
    const real = realpathSync(resolve(base, path))
    const inside = relative(base, real)
    if (!real.startsWith(base + sep) || inside.split(sep).some(part => part.startsWith('.'))) return undefined
    const info = statSync(real)
    return info.isFile() ? { path: real, size: info.size } : undefined
  } catch {
    return undefined
  }
}
