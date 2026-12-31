/**
 * Her skills: how a kind of job is done, each in a folder with a SKILL.md, as other assistants write them too. A change
 * that she wants to one that is there waits for the owner, and every version can be brought back.
 * @module @nyx-os/agent/skills
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { openPrivateDatabase, KEPT_MS, VersionLog, atOnce, findSecret, leaveNothing, type Change, type Gone, type Version } from '@nyx-os/kernel'
import { detectMemoryPoisoning } from '@nyx-os/memory'

/**
 * Reject embedded secrets, cross-session prompt-injection/sleeper poisoning, and Unicode Bidi overrides
 * before a skill is saved, proposed, or imported into the permanent prompt surface.
 */
export function guardSkillContent(text: string): void {
  const secret = findSecret(text)
  if (secret !== undefined) {
    throw new Error(`This skill holds a ${secret}, so it was not saved. Keep credentials in Settings, Saved keys instead of inside a playbook.`)
  }
  const poisoned = detectMemoryPoisoning(text)
  if (poisoned !== undefined) {
    throw new Error(`Refused to save skill matching poisoning guard rule "${poisoned}".`)
  }
}

type SqlRow = Record<string, SQLOutputValue>

export interface SkillEntry {
  readonly slug: string
  readonly name: string
  readonly description: string
  /** Words that brought it to mind in earlier versions. New ones have none, because the description says when it helps. */
  readonly triggers: readonly string[]
  readonly stepsMarkdown: string
  readonly path: string
}

/** A skill as a version keeps it: the text of its file. */
export interface SkillState { readonly text: string }

export interface PendingSkillDiff {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly triggers: readonly string[]
  readonly previousMarkdown: string
  readonly proposedMarkdown: string
  readonly status: 'pending' | 'approved' | 'rejected'
  readonly requestedBy: string
  /** Why she wants it, when nobody asked for it. */
  readonly reason: string
  readonly createdAt: number
}

export interface SkillInput {
  readonly name: string
  readonly description: string
  readonly triggers?: readonly string[]
  readonly stepsMarkdown: string
}

function slugify(name: string): string {
  const slug = name.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[đĐ]/g, 'd').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  // A name in another script still gets a folder of its own.
  return slug || `playbook-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`
}

// Once the old wording expires, a repeat of the same completed job should still stay quiet.
const jobKey = (reason: string): string => createHash('sha256').update(reason.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex')

function renderSkillMd({ name, description, triggers = [], stepsMarkdown }: SkillInput): string {
  const words = triggers.map(word => word.trim()).filter(Boolean)
  const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
  return [
    '---',
    `name: ${oneLine(name)}`,
    `description: ${oneLine(description)}`,
    ...words.length === 0 ? [] : [`triggers: [${words.map(word => JSON.stringify(word)).join(', ')}]`],
    '---',
    '',
    stepsMarkdown.trim(),
    '',
  ].join('\n')
}

export function parseSkillMd(slug: string, raw: string, path: string): SkillEntry {
  let name = slug
  let description = ''
  let triggers: string[] = []
  let body = raw
  const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw)
  if (head !== null) {
    body = raw.slice(head[0].length).trim()
    // A value can go on over several lines that stand further right.
    const fm = (head[1] ?? '').replace(/\r/g, '').replace(/:[ \t]*[>|][+-]?[ \t]*\n/g, ': ').replace(/\n[ \t]+(?!-)/g, ' ')
    const plain = (value: string): string => value.trim().replace(/^(["'])([\s\S]*)\1$/, '$2')
    for (const line of fm.split('\n')) {
      if (line.startsWith('name:')) name = plain(line.slice(5)) || slug
      else if (line.startsWith('description:')) description = plain(line.slice(12))
      else if (line.startsWith('triggers:')) {
        try {
          const parsed: unknown = JSON.parse(line.slice(9).trim())
          if (Array.isArray(parsed)) triggers = parsed.map(String)
        } catch {
          triggers = []
        }
      }
    }
  }
  return { slug, name, description, triggers, stepsMarkdown: body, path }
}

function asStr(v: SQLOutputValue | undefined): string {
  return typeof v === 'string' ? v : ''
}

function asNum(v: SQLOutputValue | undefined): number {
  return typeof v === 'number' ? v : 0
}

const toDiff = (row: SqlRow): PendingSkillDiff => ({
  id: asStr(row.id),
  slug: asStr(row.slug),
  name: asStr(row.name),
  description: asStr(row.description),
  triggers: JSON.parse(asStr(row.triggers_json) || '[]') as string[],
  previousMarkdown: asStr(row.previous_md),
  proposedMarkdown: asStr(row.proposed_md),
  status: asStr(row.status) as PendingSkillDiff['status'],
  requestedBy: asStr(row.requested_by),
  reason: asStr(row.reason),
  createdAt: asNum(row.created_at),
})

/** A folder with more in it isn't put away in the database, so the owner takes that out by hand. */
const MOST_BYTES = 50_000_000
const THEIRS: Change = { by: 'owner' }

const EMPTY_DIFF = "name = '', description = '', triggers_json = '[]', previous_md = '', proposed_md = '', reason = ''"

type SkillHint = Pick<SkillEntry, 'name' | 'description' | 'slug' | 'triggers'>

/** External edits need no watcher. Read only the header of a changed skill, up to 64 KiB. */
function readHint(slug: string, path: string): SkillHint {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.allocUnsafe(65536)
    let used = 0
    while (used < buf.length) {
      const n = readSync(fd, buf, used, Math.min(1024, buf.length - used), null)
      if (!n) break
      used += n
      const sample = buf.toString('utf8', 0, used)
      if (!/^\uFEFF?---/.test(sample) || /\n---[ \t]*\r?\n/.test(sample)) break
    }
    const { name, description, triggers } = parseSkillMd(slug, buf.toString('utf8', 0, used), path)
    return { slug, name, description, triggers }
  } finally { closeSync(fd) }
}

export class SkillStore {
  private readonly skillsDir: string
  private readonly hints = new Map<string, { stamp: string, hint: SkillHint }>()
  private readonly db: DatabaseSync
  private readonly versions: VersionLog<SkillState>
  private closed = false

  constructor(options: { readonly skillsDir: string; readonly dbPath?: string }) {
    this.skillsDir = options.skillsDir
    mkdirSync(this.skillsDir, { recursive: true })
    const dbPath = options.dbPath ?? ':memory:'
    this.db = openPrivateDatabase(dbPath)
    this.db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS skill_diffs (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        triggers_json TEXT NOT NULL,
        previous_md TEXT NOT NULL,
        proposed_md TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        requested_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      -- The other files of a deleted skill, until nobody can want them back. The file tools don't reach them here.
      CREATE TABLE IF NOT EXISTS skill_files (
        slug TEXT NOT NULL,
        deleted_n INTEGER NOT NULL,
        path TEXT NOT NULL,
        mode INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (slug, deleted_n, path)
      ) STRICT;
    `)
    const columns = new Set((this.db.prepare('PRAGMA table_info(skill_diffs)').all() as SqlRow[]).map(column => column.name))
    if (!columns.has('reason')) this.db.exec("ALTER TABLE skill_diffs ADD COLUMN reason TEXT NOT NULL DEFAULT ''")
    if (!columns.has('job_key')) {
      this.db.exec("ALTER TABLE skill_diffs ADD COLUMN job_key TEXT NOT NULL DEFAULT ''")
      const setKey = this.db.prepare('UPDATE skill_diffs SET job_key = ? WHERE id = ?')
      for (const row of this.db.prepare("SELECT id, reason FROM skill_diffs WHERE reason <> ''").all()) setKey.run(jobKey(asStr(row.reason)), asStr(row.id))
    }
    if (!columns.has('decided_at')) this.db.exec('ALTER TABLE skill_diffs ADD COLUMN decided_at INTEGER NOT NULL DEFAULT 0')
    this.versions = new VersionLog(this.db, 'skill')
    this.versions.catchUp(() => new Map(this.catalog().map(({ slug }) => [slug, { text: this.textOf(slug) ?? '' }])))
  }

  private pathOf(slug: string): string { return join(this.skillsDir, slug, 'SKILL.md') }
  private textOf(slug: string): string | undefined { return existsSync(this.pathOf(slug)) ? readFileSync(this.pathOf(slug), 'utf8') : undefined }

  private stateOf(slug: string): SkillState | undefined { const text = this.textOf(slug); return text === undefined ? undefined : { text } }

  /**
   * The one place where a skill changes. What it was before is in the database, for good, before its file is touched. So
   * neither a power cut nor a full disk can lose it.
   */
  private write(slug: string, text: string, change: Change): SkillEntry {
    guardSkillContent(text)
    this.versions.find(slug, this.stateOf(slug))
    const path = this.pathOf(slug)
    atOnce(this.db, () => {
      this.versions.note(slug, this.stateOf(slug), { text }, change)
      mkdirSync(join(this.skillsDir, slug), { recursive: true })
      // Whole or not at all.
      writeFileSync(`${path}.new`, text, 'utf8')
      renameSync(`${path}.new`, path)
    })
    return parseSkillMd(slug, text, path)
  }

  /** What she wants to keep. A new one is hers to save. A change to one that is there waits until the owner has seen it. */
  crystallize({ actor, chat = '', ...input }: SkillInput & { readonly actor: string, readonly chat?: string }): { status: 'saved'; skill: SkillEntry } | { status: 'diff-pending'; diff: PendingSkillDiff } {
    const known = this.called(input.name)
    if (known !== undefined && actor !== 'owner') return { status: 'diff-pending', diff: this.propose({ ...input, actor }) }
    return { status: 'saved', skill: this.write(known?.slug ?? this.freeSlug(input.name), renderSkillMd(input), actor === 'owner' ? { by: 'owner', chat } : { by: 'nyx', chat }) }
  }

  /** A skill or a change to one that waits for the owner, with its exact words. */
  propose({ actor, reason = '', ...input }: SkillInput & { readonly actor: string, readonly reason?: string }): PendingSkillDiff {
    const known = this.called(input.name)
    const slug = known?.slug ?? this.freeSlug(input.name)
    const triggers = input.triggers ?? known?.triggers ?? []
    const proposed = renderSkillMd({ ...input, triggers })
    guardSkillContent(proposed)
    const id = `skd_${randomUUID().slice(0, 8)}`
    this.db.prepare(`
      INSERT INTO skill_diffs (id, slug, name, description, triggers_json, previous_md, proposed_md, status, requested_by, reason, job_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
    `).run(id, slug, input.name, input.description, JSON.stringify(triggers), this.textOf(slug) ?? '', proposed, actor, reason, reason === '' ? '' : jobKey(reason), Date.now())
    return this.needDiff(id)
  }

  private needDiff(id: string): PendingSkillDiff { return toDiff(this.db.prepare('SELECT * FROM skill_diffs WHERE id = ?').get(id) as SqlRow) }

  decideDiff(diffId: string, decision: 'approve' | 'reject'): PendingSkillDiff | undefined {
    const row = this.db.prepare('SELECT * FROM skill_diffs WHERE id = ?').get(diffId) as SqlRow | undefined
    if (row === undefined) return undefined
    const { slug, previousMarkdown, proposedMarkdown, status } = toDiff(row)
    if (status !== 'pending') throw new Error('This was decided already.')
    if (decision === 'approve') {
      if ((this.textOf(slug) ?? '') !== previousMarkdown) throw new Error('This skill changed after Nyx proposed the update, so nothing was replaced. Say no to it, and ask Nyx again.')
      this.write(slug, proposedMarkdown, { by: 'nyx' })
    }
    this.db.prepare('UPDATE skill_diffs SET status = ?, decided_at = ? WHERE id = ?').run(decision === 'approve' ? 'approved' : 'rejected', Date.now(), diffId)
    return this.needDiff(diffId)
  }

  listPendingDiffs(): PendingSkillDiff[] {
    return (this.db.prepare("SELECT * FROM skill_diffs WHERE status = 'pending' ORDER BY created_at DESC").all() as SqlRow[]).map(toDiff)
  }

  /** A refusal applies to the job as well as the proposed name. Deliberate owner edits still work. */
  mayOffer(actor: string, reason: string, name?: string): boolean {
    const slug = name === undefined ? '' : this.called(name)?.slug ?? this.freeSlug(name)
    return this.db.prepare(`SELECT 1 FROM skill_diffs WHERE requested_by = ?
      AND (status = 'pending' OR (status = 'rejected' AND (job_key = ? OR slug = ?))) LIMIT 1`)
      .get(actor, jobKey(reason), slug) === undefined
  }

  /** When she last proposed something by herself, and when the owner last said no to that. */
  lastOffer(actor: string): { readonly at: number, readonly refusedAt: number } {
    const row = this.db.prepare("SELECT max(created_at) AS at, max(CASE WHEN status = 'rejected' THEN max(created_at, decided_at) END) AS refused FROM skill_diffs WHERE requested_by = ?").get(actor) as SqlRow | undefined
    return { at: asNum(row?.at), refusedAt: asNum(row?.refused) }
  }

  /** What the owner wrote or changed themselves. */
  save(slug: string | undefined, input: SkillInput, change: Change = THEIRS): SkillEntry {
    if (input.name.trim() === '' || input.stepsMarkdown.trim() === '') throw new Error('A skill needs a name and its steps.')
    const hint = slug === undefined ? undefined : this.catalog().find(skill => skill.slug === slug)
    const known = hint && this.fromHint(hint)
    if (slug !== undefined && known === undefined) throw new Error('This skill is gone.')
    const other = this.called(input.name)
    if (other !== undefined && other.slug !== known?.slug) throw new Error(`There is a skill "${other.name}" already.`)
    return this.write(known?.slug ?? this.freeSlug(input.name), renderSkillMd({ ...input, triggers: input.triggers ?? known?.triggers ?? [] }), change)
  }

  /** What a skill was before, the newest first. */
  earlier(slug: string): (Omit<Version<SkillState>, 'state'> & { readonly skill: SkillEntry })[] {
    return this.versions.earlier(slug, this.stateOf(slug)).flatMap(({ state, ...version }) => state === undefined ? [] : [{ ...version, skill: parseSkillMd(slug, state.text, this.pathOf(slug)) }])
  }

  isHersToTakeBack(slug: string, n: number): boolean { return this.versions.isHersToTakeBack(slug, n, this.stateOf(slug)) }

  bringBack(slug: string, n: number, change: Change): SkillEntry {
    const { text } = this.versions.need(slug, n)
    const { name } = parseSkillMd(slug, text, '')
    const other = this.called(name)
    if (other !== undefined && other.slug !== slug) throw new Error(`There is a skill "${other.name}" now. Give that one another name first.`)
    if (this.textOf(slug) === undefined) this.unpack(slug, n)
    return this.write(slug, text, change)
  }

  /** Without what lies there again, because somebody put its folder back by hand. */
  listGone(): Gone<SkillEntry>[] { return this.versions.gone().filter(({ id }) => this.textOf(id) === undefined).map(({ last, ...item }) => ({ ...item, last: parseSkillMd(item.id, last.text, '') })) }

  /** Nothing of its text stays, in no version, no waiting change and no file. */
  forgetForGood(slug: string): void {
    if (this.textOf(slug) !== undefined) throw new Error('Delete it first.')
    if (!this.versions.gone().some(({ id }) => id === slug)) throw new Error('It is gone already.')
    this.versions.empty(slug)
    this.leaveNothingOf([slug])
  }

  private leaveNothingOf(slugs: readonly string[]): void {
    for (const slug of slugs) {
      this.db.prepare('DELETE FROM skill_files WHERE slug = ?').run(slug)
      this.db.prepare(`UPDATE skill_diffs SET ${EMPTY_DIFF} WHERE slug = ?`).run(slug)
    }
    leaveNothing(this.db)
  }

  /** The same for the words of one earlier version. What the skill says now stays. */
  forgetVersion(slug: string, n: number): void {
    const { text } = this.versions.need(slug, n)
    this.versions.emptySome(slug, state => state.text === text)
    this.db.prepare(`UPDATE skill_diffs SET ${EMPTY_DIFF} WHERE slug = ? AND status <> 'pending' AND ? IN (previous_md, proposed_md)`).run(slug, text)
    leaveNothing(this.db)
  }

  tidy(now: number): void {
    const over = this.versions.tidy(now, slug => this.textOf(slug) !== undefined)
    // Nobody reads an old answer again. Its words are in the versions when they counted.
    const { changes } = this.db.prepare(`UPDATE skill_diffs SET ${EMPTY_DIFF} WHERE status <> 'pending' AND proposed_md <> '' AND max(created_at, decided_at) < ?`).run(now - KEPT_MS)
    // Files whose skill was put back by hand.
    for (const { slug } of this.db.prepare('SELECT DISTINCT slug FROM skill_files').all() as SqlRow[]) {
      const deleted = this.versions.of(asStr(slug)).find(({ state }) => state === undefined)
      if (deleted !== undefined && now - deleted.at > KEPT_MS) over.push(asStr(slug))
    }
    if (over.length > 0 || Number(changes) > 0) this.leaveNothingOf(over)
  }

  /** Put the other files of a folder into the database. */
  private pack(slug: string): { readonly path: string, readonly mode: number, readonly data: Uint8Array }[] {
    const root = join(this.skillsDir, slug)
    let size = 0
    // A link is kept as a link, and nothing behind it is touched.
    const filesIn = (folder: string): ReturnType<SkillStore['pack']> => readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) return filesIn(path)
      if (path === 'SKILL.md' || !(entry.isFile() || entry.isSymbolicLink())) return []
      const about = lstatSync(join(root, path))
      size += about.size
      if (size > MOST_BYTES) throw new Error('The folder of this skill holds more than 50 MB. Take out by hand what you want to keep, and delete it again.')
      return [{ path, mode: about.mode, data: entry.isSymbolicLink() ? Buffer.from(readlinkSync(join(root, path))) : readFileSync(join(root, path)) }]
    })
    return filesIn('')
  }

  /** The files that lay beside it when it was deleted after that version. They stay in the database until the skill is there again. */
  private unpack(slug: string, n: number): void {
    const root = resolve(this.skillsDir, slug)
    const files = this.db.prepare('SELECT path, mode, data FROM skill_files WHERE slug = ? AND deleted_n = (SELECT min(deleted_n) FROM skill_files WHERE slug = ? AND deleted_n > ?)').all(slug, slug, n) as unknown as { path: string, mode: number, data: Uint8Array }[]
    for (const { path, mode, data } of files) {
      if (isAbsolute(path)) throw new Error('Refused to unpack skill file outside its folder.')
      const file = resolve(root, path)
      const rel = relative(root, file)
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error('Refused to unpack skill file outside its folder.')
      }
      mkdirSync(dirname(file), { recursive: true })
      rmSync(file, { force: true })
      if ((mode & 0o170000) === 0o120000) symlinkSync(Buffer.from(data).toString(), file)
      else { writeFileSync(file, data); chmodSync(file, mode & 0o777) }
    }
  }

  /** The playbook with this name. Its folder may still have an older name. */
  private called(name: string): SkillEntry | undefined {
    const hint = this.catalog().find(skill => slugify(skill.name) === slugify(name))
    return hint && this.fromHint(hint)
  }

  private fromHint({ slug }: SkillHint): SkillEntry | undefined {
    const path = this.pathOf(slug)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined
    return parseSkillMd(slug, readFileSync(path, 'utf8'), path)
  }

  private freeSlug(name: string): string {
    const slug = slugify(name)
    let free = slug
    // The folder of a deleted one stays free too, so its versions don't mix with those of another skill.
    for (let i = 2; existsSync(join(this.skillsDir, free, 'SKILL.md')) || this.versions.of(free).length > 0; i += 1) free = `${slug.slice(0, 44)}-${i}`
    return free
  }

  remove(slug: string, change: Change = THEIRS): boolean {
    const state = this.stateOf(slug)
    if (state === undefined || !this.listSkills().some(skill => skill.slug === slug)) return false
    const files = this.pack(slug)
    atOnce(this.db, () => {
      this.versions.note(slug, state, undefined, change)
      const n = this.versions.of(slug)[0]?.n ?? 0
      const keep = this.db.prepare('INSERT INTO skill_files (slug, deleted_n, path, mode, data) VALUES (?, ?, ?, ?, ?)')
      for (const { path, mode, data } of files) keep.run(slug, n, path, mode, data)
      this.db.prepare("UPDATE skill_diffs SET status = 'rejected', decided_at = ? WHERE slug = ? AND status = 'pending'").run(Date.now(), slug)
    })
    // The skill itself goes first. Should the rest stay for once, nobody takes it for a skill.
    rmSync(this.pathOf(slug), { force: true })
    rmSync(join(this.skillsDir, slug), { recursive: true, force: true })
    return true
  }

  /** Never cache steps. A change in the file, including a restore, invalidates its metadata. */
  catalog(): SkillHint[] {
    const out: SkillHint[] = []
    const present = new Set<string>()
    if (existsSync(this.skillsDir)) for (const dir of readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue
      const slug = dir.name
      const path = this.pathOf(slug)
      const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      if (!info?.isFile()) continue
      present.add(slug)
      const stamp = `${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`
      let entry = this.hints.get(slug)
      if (entry?.stamp !== stamp) {
        entry = { stamp, hint: readHint(slug, path) }
        this.hints.set(slug, entry)
      }
      out.push(entry.hint)
    }
    for (const slug of this.hints.keys()) if (!present.has(slug)) this.hints.delete(slug)
    return out.sort((a, b) => a.slug.localeCompare(b.slug))
  }

  listSkills(): SkillEntry[] {
    if (!existsSync(this.skillsDir)) return []
    const out: SkillEntry[] = []
    for (const entry of readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const p = join(this.skillsDir, entry.name, 'SKILL.md')
      if (!existsSync(p)) continue
      out.push(parseSkillMd(entry.name, readFileSync(p, 'utf8'), p))
    }
    return out.sort((a, b) => a.slug.localeCompare(b.slug))
  }

  readSkill(nameOrSlug: string): SkillEntry | undefined {
    const slug = slugify(nameOrSlug)
    const catalog = this.catalog()
    const hint = catalog.find(s => s.slug === slug) ?? catalog.find(s => s.name.toLowerCase() === nameOrSlug.toLowerCase())
    return hint && this.fromHint(hint)
  }

  matchSkillsForMessage(message: string, limit: number = 2): SkillEntry[] {
    const lower = message.toLowerCase()
    const scored = this.catalog()
      .map((skill) => {
        let score = 0
        for (const trig of skill.triggers) {
          if (trig.trim().length > 0 && lower.includes(trig.toLowerCase())) score += 3
        }
        if (lower.includes(skill.name.toLowerCase())) score += 2
        for (const word of skill.description.toLowerCase().split(/\s+/)) {
          if (word.length >= 4 && lower.includes(word)) score += 0.5
        }
        return { skill, score }
      })
      .filter(item => item.score >= 2)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
    return scored.flatMap(({ skill }) => this.fromHint(skill) ?? [])
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
