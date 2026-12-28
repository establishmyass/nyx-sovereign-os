/**
 * What her files said on any day, kept by Git in the memory folder.
 *
 * The repository is private. It has no remote, runs no hook, and its settings are written anew at every start, so nobody
 * else's count. Changes go in through `git fast-import`: it takes the words from here and not from the folder, so each
 * change is a commit of its own, however fast they come. Without Git everything else works, only without this.
 * @module @nyx-os/memory/history
 */

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChangedBy } from '@nyx-os/kernel'
import type { FileChange, FileProblem } from './files.ts'

/** Runs Git for one repository, apart from everybody's settings. It comes from `@nyx-os/workspace`, because only that starts programs. */
export type GitRunner = (args: readonly string[], options?: { readonly input?: string | Buffer, readonly repository?: string }) => Promise<Buffer>

export interface HistoryEntry {
  /** The name of the commit. */
  readonly commit: string
  readonly at: number
  readonly by: ChangedBy
  readonly files: readonly { readonly path: string, readonly before: string | undefined, readonly after: string | undefined }[]
}

interface Commit { readonly by: ChangedBy, readonly at: number, readonly files: readonly FileChange[] }

interface Current { readonly texts: ReadonlyMap<string, string>, readonly left: ReadonlySet<string> }

export interface HistorySources {
  /** The files as they are now, and the ones to leave alone. */
  readonly current: () => Current
  /** What was deleted for good and may still be in here. Undefined when there is nothing. */
  readonly gone: () => { readonly has: (text: string) => boolean, readonly done: () => void } | undefined
}

const BRANCH = 'refs/heads/main'
const NOTHING = '0'.repeat(40)
/** It says all that Git needs, and nothing that starts a program. */
const SETTINGS = '[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n\tlogallrefupdates = false\n'
const WHO: Readonly<Record<ChangedBy, string>> = { nyx: 'Nyx', owner: 'Owner', tidying: 'Nyx at night', found: 'By hand' }

const blobId = (text: string): string => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex')
const quoted = (path: string): string => `"${path.replace(/["\\]/g, '\\$&').replaceAll('\n', '\\n')}"`

/** What a commit says. The words of a memory never stand here, because they have to go with it when it goes. */
function wordsFor({ by, files }: Commit, isFirst: boolean): string {
  if (isFirst) return 'Initial memory snapshot'
  const what = files.every(([, text]) => text === undefined) ? 'Forgot' : files.length === 1 ? 'Wrote down' : 'Changed'
  const things = files.length === 1 ? 'one thing' : `${files.length} files`
  return ({ nyx: `${what} ${things}`, owner: `The owner: ${what.toLowerCase()} ${things}`, tidying: `Tidied up: ${what.toLowerCase()} ${things}`, found: `Changed by hand in the folder: ${things}` })[by]
}

export class MemoryHistory {
  private readonly folder: string
  private readonly git: GitRunner
  private readonly sources: HistorySources
  private readonly waiting: Commit[] = []
  private line: Promise<void> = Promise.resolve()
  /** Why there is no history now, in plain words. Empty while all is well. */
  why = ''

  constructor(folder: string, git: GitRunner, sources: HistorySources) {
    this.folder = folder
    this.git = git
    this.sources = sources
  }

  /** Once at the start. What changes from now on is a step of its own, also when it comes before this is done. */
  begin(): void {
    const files = this.sources.current()
    // Pair the startup snapshot with just the erasures already pending at
    // that point. Later commits and wipes must run in queue order.
    const gone = this.sources.gone()
    this.next(async () => { await this.open(files, gone) })
  }

  /** One after the other, because each builds on the one before. */
  private next(work: () => Promise<void>): void {
    this.line = this.line.then(work).then(() => { this.why = '' }, (error: unknown) => { this.why = reasonOf(error) })
  }

  /** When everything that happened until now is in the history. */
  async settled(): Promise<void> {
    for (let line: Promise<void> | undefined; line !== this.line;) { line = this.line; await line }
  }

  private async open(files: Current, gone: ReturnType<HistorySources['gone']>): Promise<void> {
    await this.git(['version'])
    this.prepare()
    await this.wipeNow(gone)
    await this.catchUp(files)
  }

  private place(...names: string[]): string { return join(this.folder, ...names) }

  /** The few files that make a repository. `git init` would copy the templates of whoever set this computer up. */
  private prepare(): void {
    // A wipe that was cut off: the new history was whole before the old one went.
    if (!existsSync(this.place('.git')) && existsSync(this.place('.git-new'))) renameSync(this.place('.git-new'), this.place('.git'))
    for (const left of ['.git-new', '.git-old']) rmSync(this.place(left), { recursive: true, force: true })
    const about = lstatSync(this.place('.git'), { throwIfNoEntry: false })
    if (about !== undefined && !about.isDirectory()) throw new Error('Something else is called .git in the memory folder.')
    makeRepository(this.place('.git'))
    // Git writes down there what it was doing when something went wrong, with the names of files.
    for (const name of readdirSync(this.place('.git'))) if (name.startsWith('fast_import_crash_')) rmSync(this.place('.git', name), { force: true })
    // What a Git that was cut off held on to would stop every one after it.
    for (const lock of ['index.lock', 'packed-refs.lock', 'refs/heads/main.lock']) rmSync(this.place('.git', lock), { force: true })
  }

  /** Bring in what isn't in the last commit yet: the first files, what was changed by hand, and what a stop cut off. */
  private async catchUp({ texts, left }: Current = this.sources.current()): Promise<void> {
    const last = await this.lastFiles()
    const files: FileChange[] = [...texts].filter(([path, text]) => last.get(path) !== blobId(text))
    for (const path of last.keys()) if (!texts.has(path) && !left.has(path) && !existsSync(this.place(path))) files.push([path, undefined])
    if (files.length > 0) await this.commit([{ by: 'found', at: Date.now(), files }], last.size === 0)
  }

  /** Whether there is a commit. Throws when there should be one and Git can't find it. */
  private async hasBegun(): Promise<boolean> {
    if (!existsSync(this.place('.git', BRANCH)) && !readIfThere(this.place('.git', 'packed-refs')).includes(BRANCH)) return false
    await this.git(['rev-parse', '--verify', '--quiet', BRANCH])
    return true
  }

  /** Whether the repository itself is at fault, and not only Git at this moment. */
  private async isBroken(): Promise<boolean> {
    if (!existsSync(this.place('.git', 'HEAD'))) return false
    return await this.git(['fsck', '--connectivity-only', '--no-dangling', '--no-progress']).then(() => false, (error: unknown) => error instanceof Error && error.message.startsWith('git fsck: ') && !/not a git repository|it ended with (?:null|SIG)/.test(error.message))
  }

  private async lastFiles(): Promise<Map<string, string>> {
    try {
      return await this.hasBegun() ? await this.filesAt(BRANCH) : new Map<string, string>()
    } catch (error) {
      if (!await this.isBroken()) throw error
      // Such as by a copy that was made in the middle of a change. It is put aside, and a new one begins.
      renameSync(this.place('.git'), this.place(`${DAMAGED}${Date.now()}`))
      makeRepository(this.place('.git'))
      return new Map<string, string>()
    }
  }

  /** Older histories that Git couldn't read any more, for the owner. */
  damaged(): FileProblem[] {
    if (!existsSync(this.folder) || !lstatSync(this.folder).isDirectory()) return []
    return readdirSync(this.folder).filter(name => name.startsWith(DAMAGED)).map(path => ({ path, why: 'The history was damaged, so a new one began. The old one is in this folder.' }))
  }

  private async filesAt(commit: string): Promise<Map<string, string>> {
    const out = (await this.git(['ls-tree', '-r', '-z', commit])).toString('utf8')
    return new Map(out.split('\0').filter(Boolean).map((line) => {
      const [about = '', path = ''] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)]
      return [path, about.split(' ')[2] ?? '']
    }))
  }

  /** A change of hers or the owner's. It is written down as soon as the ones before it are. */
  note(by: ChangedBy, files: readonly FileChange[]): void {
    this.waiting.push({ by, at: Date.now(), files })
    if (this.waiting.length > 1) return
    this.next(async () => {
      const commits = this.waiting.splice(0)
      if (commits.length === 0) return
      // Without what came before, this would be a history with a hole. All of it is compared instead.
      if (this.why !== '') { await this.open(this.sources.current(), this.sources.gone()); return }
      await this.commit(commits).catch(async () => { await this.catchUp() })
    })
  }

  private async commit(commits: readonly Commit[], isFirst: boolean = false): Promise<void> {
    const from = await this.hasBegun() ? `from ${BRANCH}^0\n` : ''
    const parts: string[] = ['feature done\n']
    commits.forEach((commit, i) => {
      const words = wordsFor(commit, isFirst)
      parts.push(`commit ${BRANCH}\ncommitter ${WHO[commit.by]} <${commit.by}@nyx> ${Math.floor(commit.at / 1000)} +0000\ndata ${Buffer.byteLength(words)}\n${words}\n${i === 0 ? from : ''}`)
      for (const [path, text] of commit.files) parts.push(text === undefined ? `D ${quoted(path)}\n` : `M 100644 inline ${quoted(path)}\ndata ${Buffer.byteLength(text)}\n${text}\n`)
      parts.push('\n')
    })
    parts.push('done\n')
    await this.git(['fast-import', '--quiet', '--date-format=raw'], { input: parts.join('') })
    await this.showInFolder()
  }

  /** So that `git status` in the folder says the truth to a person who asks. */
  private async showInFolder(): Promise<void> { await this.git(['read-tree', BRANCH]) }

  /** What changed, the newest first. */
  async list(skip: number, limit: number): Promise<HistoryEntry[]> {
    // Without the ones that have nothing left, because all of it was deleted for good.
    return await this.read(['log', `--skip=${skip}`, `--max-count=${limit}`, BRANCH, '--', '.'])
  }

  /** One change, by the name of its commit. */
  async entry(commit: string): Promise<HistoryEntry> {
    const [entry] = await this.read(['log', '--max-count=1', nameOf(commit)])
    if (entry === undefined) throw new Error(GONE)
    return entry
  }

  /** Every file as it was after one change. */
  async textsAt(commit: string): Promise<Map<string, string>> {
    const files = await this.filesAt(nameOf(commit)).catch(() => { throw new Error(GONE) })
    const texts = await this.textsOf(files.values())
    return new Map([...files].flatMap(([path, id]) => /\.md$/i.test(path) ? [[path, texts.get(id) ?? '']] : []))
  }

  private async read(args: readonly string[]): Promise<HistoryEntry[]> {
    if (!await this.hasBegun()) return []
    const [log = '', ...rest] = args
    const out = (await this.git([log, '-z', '--raw', '--no-abbrev', '--no-renames', '--root', '--format=%x1e%H%x1f%ct%x1f%ce', ...rest]).catch(() => { throw new Error(GONE) })).toString('utf8')
    const found = out.split('\x1e').slice(1).map((part) => {
      const [about = '', ...tokens] = part.split('\0')
      const [commit = '', at = '', who = ''] = about.split('\x1f')
      const files: { path: string, before: string, after: string }[] = []
      for (let i = 0; i < tokens.length - 1; i += 1) {
        const change = /^\s*:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) [A-Z]/.exec(tokens[i] ?? '')
        if (change !== null) { files.push({ path: tokens[i + 1] ?? '', before: change[1] ?? '', after: change[2] ?? '' }); i += 1 }
      }
      const by = who.split('@')[0] ?? ''
      return { commit, at: Number(at) * 1000, by: (by in WHO ? by : 'found') as ChangedBy, files }
    })
    const texts = await this.textsOf(found.flatMap(({ files }) => files.flatMap(({ before, after }) => [before, after])))
    return found.map(({ files, ...entry }) => ({ ...entry, files: files.map(({ path, before, after }) => ({ path, before: texts.get(before), after: texts.get(after) })) }))
  }

  private async textsOf(ids: Iterable<string>): Promise<Map<string, string>> {
    const wanted = [...new Set(ids)].filter(id => id !== NOTHING && id !== '')
    if (wanted.length === 0) return new Map()
    const out = await this.git(['cat-file', '--batch'], { input: `${wanted.join('\n')}\n` })
    const texts = new Map<string, string>()
    for (let at = 0; at < out.length;) {
      const end = out.indexOf(10, at)
      const [id = '', kind, size] = out.toString('utf8', at, end).split(' ')
      if (kind !== 'blob') { at = end + 1; continue }
      texts.set(id, out.toString('utf8', end + 1, end + 1 + Number(size)))
      at = end + 2 + Number(size)
    }
    return texts
  }

  /** What was deleted for good goes from here too. */
  wipe(): void {
    const gone = this.sources.gone()
    if (gone === undefined) return
    this.next(async () => {
      // The first commit may still be waiting for Git to start when wipe()
      // is called. Only after it settles is it safe to decide no repo exists.
      if (!['.git', '.git-new', '.git-old'].some(name => existsSync(this.place(name))) && !this.damaged().length) {
        gone.done()
        if (this.why !== '') throw new Error(this.why)
        return
      }
      await this.git(['version'])
      await this.wipeNow(gone)
      await this.catchUp()
    })
  }

  /**
   * The same history once more, without those words, in a repository of its own. That takes the place of the old one, and
   * the old one is deleted. So nothing of them is left, also not where Git keeps what nobody needs any more.
   */
  private async wipeNow(gone: ReturnType<HistorySources['gone']>): Promise<void> {
    if (gone === undefined) return
    for (const name of readdirSync(this.folder)) if (name.startsWith(DAMAGED)) rmSync(this.place(name), { recursive: true, force: true })
    const repository = this.place('.git-new')
    rmSync(repository, { recursive: true, force: true })
    makeRepository(repository)
    let isEmpty = false
    try {
      if (await this.hasBegun()) {
        const all = await this.git(['fast-export', '--all', '--signed-tags=strip'])
        await this.git(['fast-import', '--quiet', '--force'], { input: withoutTexts(all, gone.has), repository })
        await this.git(['rev-parse', '--verify', '--quiet', BRANCH], { repository })
      } else isEmpty = true
    } catch (error) {
      rmSync(repository, { recursive: true, force: true })
      if (!await this.isBroken()) throw error
      // Nobody can read this history any more, but the words may still be in it. So all of it goes, and a new one begins.
      makeRepository(repository)
      isEmpty = true
    }
    if (existsSync(this.place('.git'))) renameSync(this.place('.git'), this.place('.git-old'))
    renameSync(repository, this.place('.git'))
    rmSync(this.place('.git-old'), { recursive: true, force: true })
    if (!isEmpty) await this.showInFolder()
    gone.done()
  }

  /** Once a day: put the many small files of Git together. */
  tidy(): void { this.next(async () => { await this.catchUp(); await this.git(['gc', '--auto', '--quiet']) }) }
}

const DAMAGED = '.git-damaged-'
const GONE = 'This isn\'t in the history any more. Look again.'
const nameOf = (commit: string): string => { if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(GONE); return commit }

function reasonOf(error: unknown): string {
  if ((error as { code?: unknown } | undefined)?.code === 'ENOENT') return 'Git isn\'t on this computer.'
  return error instanceof Error ? error.message.slice(0, 300) : String(error)
}

const readIfThere = (path: string): string => existsSync(path) ? readFileSync(path, 'utf8') : ''

function makeRepository(folder: string): void {
  for (const part of ['objects', 'refs/heads']) mkdirSync(join(folder, part), { recursive: true, mode: 0o700 })
  for (const [name, text] of [['HEAD', `ref: ${BRANCH}\n`], ['config', SETTINGS]] as const) if (readIfThere(join(folder, name)) !== text) writeFileSync(join(folder, name), text, { mode: 0o600 })
}

/** What `git fast-export` wrote, without the files whose text is gone. Each text has a number there, and commits name it. */
export function withoutTexts(all: Buffer, isGone: (text: string) => boolean): Buffer {
  const out: Buffer[] = []
  const gone = new Set<string>()
  const lineAt = (at: number): { readonly line: string, readonly next: number } => {
    const end = all.indexOf(10, at)
    return end < 0 ? { line: all.toString('utf8', at), next: all.length } : { line: all.toString('utf8', at, end), next: end + 1 }
  }
  for (let at = 0; at < all.length;) {
    const start = at
    let { line, next } = lineAt(at)
    if (line === 'blob') {
      let mark = ''
      while (!line.startsWith('data ')) { ({ line, next } = lineAt(next)); if (line.startsWith('mark ')) mark = line.slice(5) }
      const end = next + Number(line.slice(5))
      // The empty line behind it belongs to it, and has to go with it.
      at = all[end] === 10 ? end + 1 : end
      if (isGone(all.toString('utf8', next, end))) { gone.add(mark); continue }
    } else if (line.startsWith('data ')) at = next + Number(line.slice(5))
    else {
      at = next
      if (/^M \d+ :/.test(line) && gone.has(line.split(' ')[2] ?? '')) continue
    }
    out.push(all.subarray(start, at))
  }
  return Buffer.concat(out)
}
