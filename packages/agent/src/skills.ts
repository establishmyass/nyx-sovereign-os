/**
 * Her skills: how a kind of job is done, each in a folder with a SKILL.md, as other assistants write them too. A change
 * that she wants to one that is there waits for the owner, and every version can be brought back.
 * @module @nyx-os/agent/skills
 */

import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { VersionLog, type Change, type Gone, type Version } from '@nyx-os/kernel'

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

/** Folders of deleted skills lie here with all that is in them, until nobody can want them back. */
const DELETED = '.deleted'
const THEIRS: Change = { by: 'owner' }

export class SkillStore {
  private readonly skillsDir: string
  private readonly db: DatabaseSync
  private readonly versions: VersionLog<SkillState>
  private closed = false

  constructor(options: { readonly skillsDir: string; readonly dbPath?: string }) {
    this.skillsDir = options.skillsDir
    mkdirSync(this.skillsDir, { recursive: true })
    const dbPath = options.dbPath ?? ':memory:'
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL')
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
    `)
    if (!(this.db.prepare('PRAGMA table_info(skill_diffs)').all() as SqlRow[]).some(column => column.name === 'reason')) this.db.exec("ALTER TABLE skill_diffs ADD COLUMN reason TEXT NOT NULL DEFAULT ''")
    this.versions = new VersionLog(this.db, 'skill')
    this.versions.compareWith(new Set(this.listSkills().map(skill => skill.slug)))
  }

  private pathOf(slug: string): string { return join(this.skillsDir, slug, 'SKILL.md') }
  private textOf(slug: string): string | undefined { return existsSync(this.pathOf(slug)) ? readFileSync(this.pathOf(slug), 'utf8') : undefined }

  /** The one place where a skill changes: its file, and the line that says what it was before. */
  private write(slug: string, text: string, change: Change): SkillEntry {
    const before = this.textOf(slug)
    mkdirSync(join(this.skillsDir, slug), { recursive: true })
    // Whole or not at all, also when the power goes in the middle.
    const path = this.pathOf(slug)
    writeFileSync(`${path}.new`, text, 'utf8')
    renameSync(`${path}.new`, path)
    this.versions.note(slug, before === undefined ? undefined : { text: before }, { text }, change)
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
    const id = `skd_${randomUUID().slice(0, 8)}`
    this.db.prepare(`
      INSERT INTO skill_diffs (id, slug, name, description, triggers_json, previous_md, proposed_md, status, requested_by, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `).run(id, slug, input.name, input.description, JSON.stringify(triggers), this.textOf(slug) ?? '', renderSkillMd({ ...input, triggers }), actor, reason, Date.now())
    return this.needDiff(id)
  }

  private needDiff(id: string): PendingSkillDiff { return toDiff(this.db.prepare('SELECT * FROM skill_diffs WHERE id = ?').get(id) as SqlRow) }

  decideDiff(diffId: string, decision: 'approve' | 'reject'): PendingSkillDiff | undefined {
    const row = this.db.prepare('SELECT * FROM skill_diffs WHERE id = ?').get(diffId) as SqlRow | undefined
    if (row === undefined) return undefined
    const { slug, previousMarkdown, proposedMarkdown } = toDiff(row)
    if (decision === 'approve') {
      if ((this.textOf(slug) ?? '') !== previousMarkdown) throw new Error('This skill changed after she wrote this, so nothing was replaced. Say no to it, and ask her again.')
      this.write(slug, proposedMarkdown, { by: 'nyx' })
    }
    this.db.prepare('UPDATE skill_diffs SET status = ? WHERE id = ?').run(decision === 'approve' ? 'approved' : 'rejected', diffId)
    return this.needDiff(diffId)
  }

  listPendingDiffs(): PendingSkillDiff[] {
    return (this.db.prepare("SELECT * FROM skill_diffs WHERE status = 'pending' ORDER BY created_at DESC").all() as SqlRow[]).map(toDiff)
  }

  /** When she last proposed something by herself, and when the owner last said no to that. */
  lastOffer(actor: string): { readonly at: number, readonly refusedAt: number } {
    const row = this.db.prepare("SELECT max(created_at) AS at, max(CASE WHEN status = 'rejected' THEN created_at END) AS refused FROM skill_diffs WHERE requested_by = ?").get(actor) as SqlRow | undefined
    return { at: asNum(row?.at), refusedAt: asNum(row?.refused) }
  }

  /** What the owner wrote or changed themselves. */
  save(slug: string | undefined, input: SkillInput, change: Change = THEIRS): SkillEntry {
    if (input.name.trim() === '' || input.stepsMarkdown.trim() === '') throw new Error('A skill needs a name and its steps.')
    const known = slug === undefined ? undefined : this.listSkills().find(skill => skill.slug === slug)
    if (slug !== undefined && known === undefined) throw new Error('This skill is gone.')
    const other = this.called(input.name)
    if (other !== undefined && other.slug !== known?.slug) throw new Error(`There is a skill "${other.name}" already.`)
    return this.write(known?.slug ?? this.freeSlug(input.name), renderSkillMd({ ...input, triggers: input.triggers ?? known?.triggers ?? [] }), change)
  }

  /** What a skill was before, the newest first. */
  earlier(slug: string): (Omit<Version<SkillState>, 'state'> & { readonly skill: SkillEntry })[] {
    return this.versions.of(slug).slice(1).flatMap(({ state, ...version }) => state === undefined ? [] : [{ ...version, skill: parseSkillMd(slug, state.text, this.pathOf(slug)) }])
  }

  isHersToTakeBack(slug: string, n: number): boolean { return this.versions.isHersToTakeBack(slug, n) }

  bringBack(slug: string, n: number, change: Change): SkillEntry {
    const { text } = this.versions.need(slug, n)
    const { name } = parseSkillMd(slug, text, '')
    const other = this.called(name)
    if (other !== undefined && other.slug !== slug) throw new Error(`There is a skill "${other.name}" now. Give that one another name first.`)
    const bin = join(this.skillsDir, DELETED, slug)
    if (this.textOf(slug) === undefined && existsSync(bin)) {
      // The other files of its folder come back too.
      cpSync(bin, join(this.skillsDir, slug), { recursive: true })
      rmSync(this.pathOf(slug), { force: true })
      rmSync(bin, { recursive: true, force: true })
    }
    return this.write(slug, text, change)
  }

  /** Without what lies there again, because somebody put its folder back by hand or in the setup. */
  listGone(): Gone<SkillEntry>[] { return this.versions.gone().filter(({ id }) => this.textOf(id) === undefined).map(({ last, ...item }) => ({ ...item, last: parseSkillMd(item.id, last.text, '') })) }

  forgetForGood(slug: string): void {
    if (this.textOf(slug) !== undefined) throw new Error('Delete it first.')
    this.versions.empty(slug)
    rmSync(join(this.skillsDir, DELETED, slug), { recursive: true, force: true })
    this.db.prepare("UPDATE skill_diffs SET previous_md = '', proposed_md = '' WHERE slug = ?").run(slug)
  }

  tidy(now: number): void { for (const slug of this.versions.tidy(now)) if (this.textOf(slug) === undefined) this.forgetForGood(slug) }

  /** The playbook with this name. Its folder may still have an older name. */
  private called(name: string): SkillEntry | undefined { return this.listSkills().find(skill => slugify(skill.name) === slugify(name)) }

  private freeSlug(name: string): string {
    const slug = slugify(name)
    let free = slug
    // The folder of a deleted one stays free too, so its versions don't mix with those of another skill.
    for (let i = 2; existsSync(join(this.skillsDir, free, 'SKILL.md')) || this.versions.of(free).length > 0; i += 1) free = `${slug.slice(0, 44)}-${i}`
    return free
  }

  remove(slug: string, change: Change = THEIRS): boolean {
    const text = this.textOf(slug)
    if (text === undefined || !this.listSkills().some(skill => skill.slug === slug)) return false
    const bin = join(this.skillsDir, DELETED, slug)
    rmSync(bin, { recursive: true, force: true })
    mkdirSync(dirname(bin), { recursive: true })
    renameSync(join(this.skillsDir, slug), bin)
    this.versions.note(slug, { text }, undefined, change)
    this.db.prepare("UPDATE skill_diffs SET status = 'rejected' WHERE slug = ? AND status = 'pending'").run(slug)
    return true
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
    const p = join(this.skillsDir, slug, 'SKILL.md')
    if (existsSync(p)) return parseSkillMd(slug, readFileSync(p, 'utf8'), p)
    return this.listSkills().find(s => s.name.toLowerCase() === nameOrSlug.toLowerCase())
  }

  matchSkillsForMessage(message: string, limit: number = 2): SkillEntry[] {
    const lower = message.toLowerCase()
    const scored = this.listSkills()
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
    return scored.map(item => item.skill)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
