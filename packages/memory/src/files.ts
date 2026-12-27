/**
 * Her memory as files. They are what counts, and the database beside them is an index that is made from them again.
 *
 * For each thing three states are compared: what its file says, what its row says, and what both said when they were
 * last the same. A file that changed was changed by hand, so its row follows. A row that changed was changed by her,
 * and the program stopped before the file was written, or by an older Nyx, which knows no files. Then the file follows.
 * So it doesn't matter where the two were cut apart, and nothing is lost.
 * @module @nyx-os/memory/files
 */

import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { atOnce, type Change } from '@nyx-os/kernel'
import type { MemoryHistory } from './history.ts'
import { fileName, readPage, readTime, showTime, writePage, type Page } from './page.ts'
import { readFolder } from './scopes.ts'
import { detectEmbeddedSecret } from './secret-guard.ts'

export interface Times { readonly created: number, readonly updated: number }
export interface Standing<State> extends Times { readonly state: State }

/** One kind of thing that has files: memories, rules, promises, relations. */
export interface Shelf<State extends object = object> {
  /** How its ids begin, such as `mem_`. */
  readonly prefix: string
  ids(): string[]
  now(id: string): Standing<State> | undefined
  page(state: State): Page
  /** What a file says. Throws the reason when it can't be used. `before` helps out when the lines at the top are gone. */
  read(head: Readonly<Record<string, string>>, text: string, folder: string, before: State | undefined): State
  /** It on one line. */
  line(state: State): string
  put(id: string, state: State | undefined, change: Change, times?: Times): void
}

/** A file that she can't use, or something that she can't write into one. */
export interface FileProblem { readonly path?: string, readonly id?: string, readonly line?: string, readonly why: string }

interface Known { readonly path: string, readonly hash: string }
interface OnDisk {
  readonly id: string | undefined
  readonly path: string
  readonly hash: string
  readonly stamp: string
  readonly why?: string
  /** Somebody took its id out. It gets one again, because the history and a deletion for good go by that. */
  readonly hasNoId?: boolean
}
export type FileChange = readonly [path: string, text: string | undefined]

const LONGEST = 200_000
const FOUND: Change = { by: 'found' }

export const newId = (prefix: string): string => `${prefix}${randomBytes(5).toString('hex')}`
/** The same for the same state, in whatever order its parts were put together. */
export const hashOf = (state: object): string => createHash('sha256').update(JSON.stringify(Object.entries(state).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : 1))).digest('hex').slice(0, 32)

export class MemoryFiles {
  private readonly db: DatabaseSync
  private readonly root: string | undefined
  private readonly shelves: Shelf[] = []
  private history: MemoryHistory | undefined
  /** What stood in each file when it was last read or written. */
  private readonly seen = new Map<string, OnDisk>()
  private readonly touched = new Map<string, Change>()
  /** Ids whose file can't be used now, so it isn't written over either. */
  private blocked = new Set<string>()
  /** Folders with a new or another file, until the disk has that for sure. */
  private readonly changedFolders = new Set<string>()
  private readonly watchers = new Map<string, FSWatcher>()
  private timer: NodeJS.Timeout | undefined
  private found: FileProblem[] = []
  private readonly unwritten = new Map<string, FileProblem>()
  /** Those of them that can never stand in a file as they are now. */
  private readonly refused = new Set<string>()

  constructor(db: DatabaseSync, root: string | undefined) {
    this.db = db
    this.root = root
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_files (id TEXT PRIMARY KEY, path TEXT NOT NULL, hash TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS memory_notes (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    `)
  }

  add<State extends object>(shelf: Shelf<State>): void { this.shelves.push(shelf as unknown as Shelf) }
  /** `mem_1` belongs to the shelf for memories. */
  shelfOf(id: string | undefined): Shelf | undefined { return id === undefined || !/^[a-z]{3}_[\w-]{1,64}$/.test(id) ? undefined : this.shelves.find(({ prefix }) => id.startsWith(prefix)) }
  all(): readonly Shelf[] { return this.shelves }

  /** A small thing to remember beside the index. */
  note(name: string): string | undefined { return this.db.prepare('SELECT value FROM memory_notes WHERE name = ?').get(name)?.value as string | undefined }
  setNote(name: string, value: string): void { this.db.prepare('INSERT INTO memory_notes (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(name, value) }

  /** Files that don't work, and what has no file, for the owner. */
  get problems(): readonly FileProblem[] { return [...this.found, ...this.unwritten.values()] }
  /** Since the first time that everything stood in files, what they say counts. */
  private get counts(): boolean { return this.note('files') === 'count' }

  /** Once at the start. The history looks at the files by itself then. */
  open(history: MemoryHistory | undefined): void {
    if (this.root === undefined) return
    // She starts without her files rather than not at all. The index has everything, and the owner hears what is wrong.
    try { this.look() } catch (error) { this.found.push({ why: `The folder of her memory can't be used: ${error instanceof Error ? error.message : String(error)}` }) }
    this.history = history
    history?.begin()
  }

  /** All of it happens or nothing, and the files follow at once. */
  at<Result>(work: () => Result): Result {
    if (this.db.isTransaction) return work()
    let result: Result
    try { result = atOnce(this.db, work) } catch (error) { this.touched.clear(); throw error }
    this.follow()
    return result
  }

  /** Before something changes: what the owner wrote into its file a moment ago comes first, so that it isn't lost. */
  notice(id: string): void {
    const known = this.root === undefined ? undefined : this.known(id)
    if (known === undefined || !this.counts || this.stampOf(known.path) === (this.seen.get(known.path)?.stamp ?? '')) return
    const file = this.readFile(known.path, id)
    // Words that she can't use are still the owner's, so nothing is written over them.
    if (file?.why !== undefined && !this.blocked.has(id)) { this.blocked.add(id); this.found.push({ path: file.path, why: file.why }) }
    if (file === undefined || file.why !== undefined || file.id !== id || file.hash === known.hash) return
    this.takeIn(id, file)
  }

  /** It changed in the index, so its file follows when the change counts. */
  touch(id: string, change: Change): void { if (this.root !== undefined) this.touched.set(id, change) }

  private follow(): void {
    if (this.touched.size === 0) return
    const [change] = this.touched.values()
    const ids = new Set([...this.touched.keys(), ...this.unwritten.keys()])
    this.touched.clear()
    const files = this.inOrder(ids).flatMap(id => this.writeOut(id))
    this.keepFolders()
    if (files.length > 0 && change !== undefined) this.history?.note(change.by, files)
  }

  /** New ones first and deleted ones last, so that a stop in between leaves one too many and never one too few. */
  private inOrder(ids: Iterable<string>): string[] {
    const place = (id: string): number => this.shelfOf(id)?.now(id) === undefined ? 2 : this.known(id) === undefined ? 0 : 1
    return [...ids].map(id => [id, place(id)] as const).sort((a, b) => a[1] - b[1]).map(([id]) => id)
  }

  /**
   * Compare all files with the index. With `isRebuild` only the files count, and the index is made from them.
   * It holds the database meanwhile, so that a second program beside this one never sees a change half done.
   */
  look({ isRebuild = false }: { readonly isRebuild?: boolean } = {}): void {
    if (this.root === undefined) return
    let files: FileChange[] = []
    atOnce(this.db, () => { files = this.compare(isRebuild) })
    this.keepFolders()
    if (!this.counts && this.isAllWritten()) this.setNote('files', 'count')
    this.keepWatch()
    if (files.length > 0) this.history?.note('found', files)
  }

  private compare(isRebuild: boolean): FileChange[] {
    const { paths, folders } = this.scan()
    const known = new Map((this.db.prepare('SELECT id, path, hash FROM memory_files').all() as unknown as (Known & { id: string })[]).map(({ id, path, hash }) => [id, { path, hash }]))
    // An empty folder is one that got lost, such as a disk that isn't there. Nobody deletes everything by hand like that.
    if (paths.length === 0 && folders.length === 0 && known.size > 0) {
      this.db.exec('DELETE FROM memory_files')
      this.setNote('files', 'begin')
      known.clear()
    }
    const counts = this.counts
    const idAt = new Map([...known].map(([id, { path }]) => [path, id]))
    this.found = []
    this.blocked = new Set()
    this.seen.clear()
    const withId = new Map<string, OnDisk[]>()
    const strays: OnDisk[] = []
    // Of two files with the same id, the one that was there before comes first.
    for (const path of paths.sort((a, b) => Number(idAt.has(b)) - Number(idAt.has(a)))) {
      const file = this.readFile(path, idAt.get(path))
      if (file === undefined) continue
      this.seen.set(path, file)
      if (file.why !== undefined) {
        this.found.push({ path, why: file.why })
        const id = file.id ?? idAt.get(path)
        if (id !== undefined) this.blocked.add(id)
      } else if (file.id === undefined) strays.push(file)
      else withId.set(file.id, [...withId.get(file.id) ?? [], file])
    }

    const changes: FileChange[] = []
    const ids = new Set([...known.keys(), ...withId.keys(), ...this.shelves.flatMap(shelf => shelf.ids())])
    for (const id of ids) {
      const [last, shelf, files = []] = [known.get(id), this.shelfOf(id), withId.get(id)]
      if (shelf === undefined || (this.blocked.has(id) && files.length === 0)) continue
      this.blocked.delete(id)
      const row = shelf.now(id)
      const rowHash = row === undefined ? undefined : hashOf(row.state)
      const file = files.find(({ hash }) => hash === rowHash) ?? files[0]
      for (const other of files) {
        if (other === file) continue
        // The same words twice is what a stop in the middle leaves. Other words are a copy that somebody made of it.
        if (other.hash === rowHash || other.hash === last?.hash || other.hash === file?.hash) changes.push(this.remove(other.path))
        else strays.push(other)
      }
      if (file !== undefined && file.hash === rowHash) {
        if (file.hasNoId === true) this.touched.set(id, FOUND)
        else if (last?.hash !== file.hash || last.path !== file.path) changes.push(...this.remember(id, file), ...moved(last, file))
        continue
      }
      const [fileChanged, rowChanged] = [file?.hash !== last?.hash, rowHash !== last?.hash]
      const fileCounts = isRebuild ? file !== undefined || last !== undefined
        : counts ? fileChanged && (file !== undefined || !rowChanged)
        : file !== undefined && row === undefined
      if (fileCounts) this.orSay(file?.path, () => { changes.push(...this.takeIn(id, file)) })
      else {
        if (file !== undefined && last?.path !== file.path) this.remember(id, file)
        this.touched.set(id, FOUND)
      }
    }
    for (const file of strays) this.orSay(file.path, () => { changes.push(...this.adopt(file)) })
    // What the index says anew, and what a change by hand took with it.
    for (const id of this.inOrder(this.touched.keys())) changes.push(...this.writeOut(id))
    this.touched.clear()
    return changes
  }

  /** One file that can't be taken in doesn't keep her from reading the others. */
  private orSay(path: string | undefined, work: () => void): void {
    try { work() } catch (error) { this.found.push({ ...(path === undefined ? {} : { path }), why: error instanceof Error ? error.message : String(error) }) }
  }

  /** A file says something else than the index, or is gone. */
  private takeIn(id: string, file: OnDisk | undefined): FileChange[] {
    const shelf = this.shelfOf(id)
    if (shelf === undefined) return []
    const before = shelf.now(id)
    const last = this.known(id)
    if (file === undefined) {
      this.db.prepare('DELETE FROM memory_files WHERE id = ?').run(id)
      shelf.put(id, undefined, FOUND)
      return last === undefined ? [] : [[last.path, undefined]]
    }
    // It is known now, so the change below doesn't look here again.
    this.seen.set(file.path, file)
    const { head, text } = this.parse(file.path)
    const times = before === undefined ? this.timesOf(head, file.path) : { created: before.created, updated: Date.now() }
    shelf.put(id, shelf.read(head, text, folderOf(file.path), before?.state), FOUND, times)
    const written = this.remember(id, file)
    return [...(file.hasNoId === true ? [] : written), ...moved(last, file)]
  }

  /** A file that somebody put there, without an id of its own. It becomes one of hers. */
  private adopt(file: OnDisk): FileChange[] {
    const shelf = this.shelfFor(folderOf(file.path))
    if (shelf === undefined) return []
    const { head, text } = this.parse(file.path)
    const id = newId(shelf.prefix)
    shelf.put(id, shelf.read(head, text, folderOf(file.path), undefined), FOUND, this.timesOf(head, file.path))
    this.touched.delete(id)
    const written = this.writeOut(id)
    // Where nothing can be written, it stays known by its place.
    return written.length > 0 ? [...written, this.remove(file.path)] : this.remember(id, file)
  }

  private timesOf(head: Readonly<Record<string, string>>, path: string): Times {
    const changed = Math.round(statSync(this.place(path)).mtimeMs)
    const read = (value: string | undefined): number => { try { return readTime(value) ?? changed } catch { return changed } }
    return { created: read(head.created), updated: read(head.updated) }
  }

  private place(path: string): string { return join(this.root ?? '', path) }
  private known(id: string): Known | undefined { return this.db.prepare('SELECT path, hash FROM memory_files WHERE id = ?').get(id) as unknown as Known | undefined }

  /** File and row say the same from here on. @returns the change for the history */
  private remember(id: string, file: OnDisk): FileChange[] {
    this.db.prepare('INSERT INTO memory_files (id, path, hash) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET path = excluded.path, hash = excluded.hash').run(id, file.path, file.hash)
    this.seen.set(file.path, { ...file, id })
    return [[file.path, readFileSync(this.place(file.path), 'utf8')]]
  }

  private remove(path: string): FileChange {
    rmSync(this.place(path), { force: true })
    this.seen.delete(path)
    this.changedFolders.add(folderOf(path))
    return [path, undefined]
  }

  /** Write the file of one thing as the index has it now, or take it away. @returns what changed */
  private writeOut(id: string): FileChange[] {
    const shelf = this.shelfOf(id)
    if (shelf === undefined || this.root === undefined || this.blocked.has(id)) return []
    const now = shelf.now(id)
    const last = this.known(id)
    this.unwritten.delete(id)
    this.refused.delete(id)
    try {
      if (now === undefined) {
        if (last === undefined) return []
        const gone = this.remove(last.path)
        this.db.prepare('DELETE FROM memory_files WHERE id = ?').run(id)
        return [gone]
      }
      const hash = hashOf(now.state)
      if (last?.hash === hash && this.seen.get(last.path)?.hasNoId !== true && existsSync(this.place(last.path))) return []
      const { folder, name, head, text } = shelf.page(now.state)
      const full = writePage({ id, ...head, created: showTime(now.created), updated: showTime(now.updated) }, text)
      const why = this.whyNot(shelf, full, folder, hash)
      if (why !== '') {
        this.unwritten.set(id, { id, line: shelf.line(now.state), why })
        this.refused.add(id)
        if (last === undefined) return []
        this.db.prepare('DELETE FROM memory_files WHERE id = ?').run(id)
        return [this.remove(last.path)]
      }
      const path = `${folder}/${[fileName(name), id].filter(Boolean).join('.')}.md`
      this.writeFile(path, full)
      const file = { id, path, hash, stamp: this.stampOf(path) }
      const written = this.remember(id, file)
      return last === undefined || last.path === path ? written : [...written, this.remove(last.path)]
    } catch (error) {
      // The index has it, and the next change or the next start tries again.
      this.unwritten.set(id, { id, why: `Its file could not be written: ${error instanceof Error ? error.message : String(error)}` })
      return []
    }
  }

  /** Why something can't stand in a file. One that she couldn't read again would be worth nothing. */
  private whyNot(shelf: Shelf, full: string, folder: string, hash: string): string {
    if (Buffer.byteLength(full) > LONGEST) return 'It is too long for a file.'
    const secret = detectEmbeddedSecret(full)
    if (secret !== undefined) return `${HOLDS} ${secret}, so it stands in no file. Take that out, and it gets one.`
    try {
      const { head, text } = readPage(full)
      return hashOf(shelf.read(head, text, folder, undefined)) === hash ? '' : 'It can\'t be written into a file as it is. Save it anew, and it gets one.'
    } catch (error) {
      return `It can't stand in a file. ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /** Whole or not at all, also when the power goes. */
  private writeFile(path: string, text: string): void {
    const folder = dirname(this.place(path))
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const half = join(folder, `.${randomBytes(4).toString('hex')}.half`)
    writeFileSync(half, text, { mode: 0o600, flush: true })
    renameSync(half, this.place(path))
    this.changedFolders.add(folderOf(path))
  }

  /** That a file is there, or no more, is written into its folder. */
  private keepFolders(): void {
    for (const folder of this.changedFolders) {
      // Windows can't do this for a folder, and doesn't need it.
      try { const handle = openSync(this.place(folder), 'r'); try { fsyncSync(handle) } finally { closeSync(handle) } } catch { /* The files themselves are safe. */ }
    }
    this.changedFolders.clear()
  }

  private stampOf(path: string): string {
    const about = statSync(this.place(path), { throwIfNoEntry: false })
    return about === undefined ? '' : `${about.mtimeMs}:${about.size}:${about.ino}`
  }

  private parse(path: string): ReturnType<typeof readPage> { return readPage(readFileSync(this.place(path), 'utf8')) }

  /** What a file says now. Undefined when it isn't there any more. `why` says why it can't be used. */
  private readFile(path: string, knownId: string | undefined): OnDisk | undefined {
    const stamp = this.stampOf(path)
    if (stamp === '') return undefined
    let id = knownId
    const bad = (why: string): OnDisk => ({ id, path, hash: '', stamp, why })
    try {
      if (statSync(this.place(path)).size > LONGEST) return bad('It is too long for one memory.')
      const raw = readFileSync(this.place(path), 'utf8')
      if (raw.trim() === '' || raw.includes('\0')) return bad('There is no text in it.')
      const { head, text } = readPage(raw)
      if (this.shelfOf(head.id) !== undefined) id = head.id
      const secret = detectEmbeddedSecret(raw)
      if (secret !== undefined) return bad(`${HOLDS} ${secret}, so she doesn't read it. Keys belong under Settings, Saved keys.`)
      const shelf = this.shelfOf(id) ?? this.shelfFor(folderOf(path))
      if (shelf === undefined) return bad('She doesn\'t know this folder.')
      return { id, path, stamp, ...(id !== undefined && head.id !== id ? { hasNoId: true } : {}), hash: hashOf(shelf.read(head, text, folderOf(path), id === undefined ? undefined : shelf.now(id)?.state)) }
    } catch (error) {
      return bad(error instanceof Error ? error.message : String(error))
    }
  }

  /** Which kind a new file in this folder is. */
  private shelfFor(folder: string): Shelf | undefined {
    const [first = ''] = readFolder(folder).rest
    const prefix = ({ rules: 'lrn_', promises: 'cmt_', relations: 'rel_', things: 'ent_' } as Readonly<Record<string, string>>)[first] ?? 'mem_'
    return this.shelves.find(shelf => shelf.prefix === prefix)
  }

  /** Everything whose name doesn't begin with a dot. A link could lead anywhere, so it isn't followed. */
  private scan(): { readonly paths: string[], readonly folders: string[] } {
    const [paths, folders]: [string[], string[]] = [[], []]
    const walk = (folder: string): void => {
      for (const entry of readdirSync(this.place(folder), { withFileTypes: true })) {
        const path = folder === '' ? entry.name : `${folder}/${entry.name}`
        if (entry.name.startsWith('.')) { if (/^\.[0-9a-f]{8}\.half$/.test(entry.name)) rmSync(this.place(path), { force: true }) }
        else if (entry.isDirectory()) { folders.push(path); walk(path) }
        else if (entry.isFile() && /\.md$/i.test(entry.name)) paths.push(path)
      }
    }
    mkdirSync(this.root ?? '', { recursive: true, mode: 0o700 })
    walk('')
    return { paths, folders }
  }

  /** Before the files count for the first time: every one is read again and compared with what it was made from. */
  private isAllWritten(): boolean {
    const missing = this.shelves.flatMap(shelf => shelf.ids().filter((id) => {
      const now = shelf.now(id)
      if (now === undefined || this.refused.has(id)) return false
      const path = this.known(id)?.path
      return path === undefined || this.readFile(path, id)?.hash !== hashOf(now.state)
    }))
    if (missing.length === 0) return true
    this.found.push({ why: `${missing.length} of the things that she knows couldn't be written into files yet. She has them all, and tries again at the next start.` })
    return false
  }

  /** What stands in the files now, for the history, and which ones it leaves alone. */
  current(): { readonly texts: ReadonlyMap<string, string>, readonly left: ReadonlySet<string> } {
    const texts = new Map<string, string>()
    const known = this.db.prepare('SELECT id, path FROM memory_files').all() as unknown as (Known & { id: string })[]
    const left = new Set(this.found.flatMap(({ path }) => path === undefined ? [] : [path]))
    for (const { id, path } of known) {
      if (left.has(path)) continue
      try {
        const text = readFileSync(this.place(path), 'utf8')
        // Without its id nobody could find it there again to take it out. The next look puts it back.
        if (readPage(text).head.id === id) texts.set(path, text)
        else left.add(path)
      } catch { /* It went a moment ago, and the next look sees that. */ }
    }
    return { texts, left }
  }

  // ── While she runs ─────────────────────────────────────────────────────────

  /** Notice a change by hand at once. Where a system can't tell, the next start or a press in the app finds it. */
  private keepWatch(): void {
    const folders = new Set(['', ...this.scan().folders])
    for (const [folder, watcher] of this.watchers) if (!folders.has(folder)) { watcher.close(); this.watchers.delete(folder) }
    for (const folder of folders) {
      if (this.watchers.has(folder)) continue
      try {
        const watcher = watch(this.place(folder), { persistent: false }, (_event, name) => { this.heard(folder, name) })
        watcher.on('error', () => { watcher.close(); this.watchers.delete(folder) })
        this.watchers.set(folder, watcher)
      } catch { /* Too many are watched already. */ }
    }
  }

  private heard(folder: string, name: string | null): void {
    if (name?.startsWith('.') === true) return
    const path = name === null ? undefined : folder === '' ? name : `${folder}/${name}`
    // Her own writing is no news.
    if (path !== undefined && this.stampOf(path) === (this.seen.get(path)?.stamp ?? '')) return
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      try { this.look() } catch { /* The database is busy. The next look finds it. */ }
    }, 300).unref()
  }

  close(): void {
    clearTimeout(this.timer)
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
  }
}

const HOLDS = 'It holds a'
const folderOf = (path: string): string => dirname(path) === '.' ? '' : dirname(path)
const moved = (last: Known | undefined, file: OnDisk): FileChange[] => last === undefined || last.path === file.path ? [] : [[last.path, undefined]]
