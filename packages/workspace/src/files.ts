/**
 * The files in her workspace: for the owner to look at and take away, for mails, and for backups.
 * @module @nyx-os/workspace/files
 */

import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { KeptFile, OpenFile, WorkspaceFile } from './types.ts'

const SKIP = new Set(['node_modules', '__pycache__', 'dist', 'build', 'target', 'venv'])
const MAX_LOOKED_AT = 20_000
/** Files beyond these are left out of a backup: they can be made or fetched again. */
const MAX_KEPT_FILE = 50_000_000
const MAX_KEPT = 1_000_000_000
const NOT_KEPT = new Set(['node_modules', '.venv', '__pycache__', '.cache'])

const slashes = (root: string, path: string): string => relative(root, path).split(sep).join('/')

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
        const about = lstatSync(path, { throwIfNoEntry: false })
        if (about !== undefined) found.push({ path: slashes(root, path), size: about.size, changedAt: Math.round(about.mtimeMs) })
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
    if (!real.startsWith(base + sep) || relative(base, real).split(sep).some(part => part.startsWith('.'))) return undefined
    const about = statSync(real)
    return about.isFile() ? { path: real, size: about.size } : undefined
  } catch {
    return undefined
  }
}

export function openWorkspaceFile(root: string, path: string): OpenFile | undefined {
  const found = findWorkspaceFile(root, path)
  // The end is fixed, so a file that grows meanwhile doesn't break the answer.
  return found === undefined ? undefined : { name: basename(found.path), size: found.size, content: createReadStream(found.path, { end: Math.max(0, found.size - 1) }) }
}

/** Take a file for a mail. A path that leads out of the workspace counts as outside, however it is written. */
export function takeWorkspaceFile(root: string, path: string, most: number): { readonly name: string, readonly content: Buffer } {
  const base = realpathSync(root)
  const wanted = resolve(base, path)
  const real = existsSync(wanted) ? realpathSync(wanted) : wanted
  if (!real.startsWith(base + sep)) throw new Error('Only files in her workspace can go with this.')
  const about = statSync(real, { throwIfNoEntry: false })
  if (about?.isFile() !== true) throw new Error(`There is no file "${path}".`)
  if (about.size > most) throw new Error(`"${path}" is too large.`)
  return { name: basename(real), content: readFileSync(real) }
}

/** Put a new file into a folder. A name that is taken gets a number. */
export function saveWorkspaceFile(root: string, folder: string, name: string, content: Buffer): string {
  const place = resolve(root, folder)
  if (place !== resolve(root) && !place.startsWith(resolve(root) + sep)) throw new Error('This folder lies outside of her workspace.')
  mkdirSync(place, { recursive: true })
  const plain = basename(name).replace(/^\.+/, '') || 'file'
  let target = join(place, plain)
  for (let i = 2; existsSync(target); i += 1) target = join(place, `${i} ${plain}`)
  writeFileSync(target, content, { mode: 0o600, flag: 'wx' })
  return slashes(root, target)
}

function isDatabase(path: string): boolean {
  try {
    const file = openSync(path, 'r')
    const start = Buffer.alloc(15)
    try { readSync(file, start) } finally { closeSync(file) }
    return start.toString('latin1') === 'SQLite format 3'
  } catch {
    return false
  }
}

/** Every file for a backup. A link could lead anywhere, so it isn't followed. A database comes with the rows that still stand beside it. */
export async function* keepWorkspaceFiles(root: string): AsyncGenerator<KeptFile, number> {
  let leftOut = 0
  let total = 0
  const work = mkdtempSync(join(tmpdir(), 'nyx-keep-'))
  const copy = join(work, 'copy')
  function* filesIn(folder: string): Generator<string> {
    let names: string[]
    try { names = readdirSync(folder) } catch (error) { if ((error as { code?: unknown }).code !== 'ENOENT') leftOut += 1; return }
    for (const name of names) {
      if (NOT_KEPT.has(name)) continue
      const path = join(folder, name)
      const about = lstatSync(path, { throwIfNoEntry: false })
      // What a database keeps beside its file goes into the copy of it.
      const main = name.replace(/-(?:wal|shm|journal)$/, '')
      // A name that isn't written in Unicode can't be opened by it.
      if (about === undefined && name.includes('\uFFFD')) leftOut += 1
      if (about?.isDirectory() === true) yield* filesIn(path)
      else if (about?.isFile() === true && !(main !== name && names.includes(main) && isDatabase(join(folder, main)))) yield path
    }
  }
  try {
    for (const path of filesIn(root)) {
      let content: Buffer
      let mode: number
      try {
        const about = statSync(path)
        if (about.size > MAX_KEPT_FILE || total + about.size > MAX_KEPT) { leftOut += 1; continue }
        ;({ mode } = about)
        // A file is read at once. So one that is replaced meanwhile is the old or the new one, never half of both.
        content = readFileSync(path)
        if (content.subarray(0, 15).toString('latin1') === 'SQLite format 3' && (statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0) {
          rmSync(copy, { force: true })
          const db = new DatabaseSync(path)
          try { db.exec('PRAGMA busy_timeout = 10000'); db.exec(`VACUUM INTO '${copy.replaceAll('\'', '\'\'')}'`) } finally { db.close() }
          mode = 0o600
          content = readFileSync(copy)
        }
      } catch (error) {
        if ((error as { code?: unknown }).code !== 'ENOENT') leftOut += 1
        continue
      }
      total += content.length
      yield { path: slashes(root, path), mode, size: content.length, content: (async function* () { yield content })() }
    }
    return leftOut
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
