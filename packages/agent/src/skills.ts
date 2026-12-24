/**
 * Procedural `SKILL.md` crystallization store with owner Diff approval guard
 * for existing standing playbooks (inspired by Hermes Agent / Grok Bot "show it once").
 * @module @nyx-os/agent/skills
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'

type SqlRow = Record<string, SQLOutputValue>

export interface SkillEntry {
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly triggers: readonly string[]
  readonly stepsMarkdown: string
  readonly path: string
}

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
  readonly createdAt: number
}

function slugify(name: string): string {
  const slug = name.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[đĐ]/g, 'd').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  // A name in another script still gets a folder of its own.
  return slug || `playbook-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`
}

function renderSkillMd(input: {
  readonly name: string
  readonly description: string
  readonly triggers: readonly string[]
  readonly stepsMarkdown: string
}): string {
  const triggerList = input.triggers.map(t => t.trim()).filter(Boolean)
  const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
  return [
    '---',
    `name: ${oneLine(input.name)}`,
    `description: ${oneLine(input.description)}`,
    `triggers: [${triggerList.map(t => JSON.stringify(t)).join(', ')}]`,
    '---',
    '',
    input.stepsMarkdown.trim(),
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

export class SkillStore {
  private readonly skillsDir: string
  private readonly db: DatabaseSync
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
  }

  crystallize(input: {
    readonly name: string
    readonly description: string
    readonly triggers: readonly string[]
    readonly stepsMarkdown: string
    readonly actor: string
    readonly requireDiffApproval?: boolean
  }): { status: 'saved'; skill: SkillEntry } | { status: 'diff-pending'; diff: PendingSkillDiff } {
    const slug = this.called(input.name)?.slug ?? this.freeSlug(input.name)
    const dir = join(this.skillsDir, slug)
    const filePath = join(dir, 'SKILL.md')
    const rendered = renderSkillMd(input)
    const exists = existsSync(filePath)
    const mustStageDiff = input.requireDiffApproval === true || (exists && input.actor !== 'owner')
    if (mustStageDiff) {
      const previous = exists ? readFileSync(filePath, 'utf8') : ''
      const id = `skd_${randomUUID().slice(0, 8)}`
      const now = Date.now()
      this.db.prepare(`
        INSERT INTO skill_diffs (id, slug, name, description, triggers_json, previous_md, proposed_md, status, requested_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `).run(id, slug, input.name, input.description, JSON.stringify(input.triggers), previous, rendered, input.actor, now)
      return {
        status: 'diff-pending',
        diff: {
          id,
          slug,
          name: input.name,
          description: input.description,
          triggers: input.triggers,
          previousMarkdown: previous,
          proposedMarkdown: rendered,
          status: 'pending',
          requestedBy: input.actor,
          createdAt: now,
        },
      }
    }
    mkdirSync(dir, { recursive: true })
    writeFileSync(filePath, rendered, 'utf8')
    return { status: 'saved', skill: parseSkillMd(slug, rendered, filePath) }
  }

  decideDiff(diffId: string, decision: 'approve' | 'reject'): PendingSkillDiff | undefined {
    const row = this.db.prepare('SELECT * FROM skill_diffs WHERE id = ?').get(diffId) as SqlRow | undefined
    if (row === undefined) return undefined
    const status = decision === 'approve' ? 'approved' : 'rejected'
    if (decision === 'approve') {
      const slug = asStr(row.slug)
      const dir = join(this.skillsDir, slug)
      const path = join(dir, 'SKILL.md')
      if ((existsSync(path) ? readFileSync(path, 'utf8') : '') !== asStr(row.previous_md)) throw new Error('This playbook changed after she wrote this, so nothing was replaced. Say no to it, and ask her again.')
      mkdirSync(dir, { recursive: true })
      writeFileSync(path, asStr(row.proposed_md), 'utf8')
    }
    this.db.prepare('UPDATE skill_diffs SET status = ? WHERE id = ?').run(status, diffId)
    return {
      id: asStr(row.id),
      slug: asStr(row.slug),
      name: asStr(row.name),
      description: asStr(row.description),
      triggers: JSON.parse(asStr(row.triggers_json) || '[]') as string[],
      previousMarkdown: asStr(row.previous_md),
      proposedMarkdown: asStr(row.proposed_md),
      status,
      requestedBy: asStr(row.requested_by),
      createdAt: asNum(row.created_at),
    }
  }

  listPendingDiffs(): PendingSkillDiff[] {
    const rows = this.db.prepare("SELECT * FROM skill_diffs WHERE status = 'pending' ORDER BY created_at DESC").all() as SqlRow[]
    return rows.map(row => ({
      id: asStr(row.id),
      slug: asStr(row.slug),
      name: asStr(row.name),
      description: asStr(row.description),
      triggers: JSON.parse(asStr(row.triggers_json) || '[]') as string[],
      previousMarkdown: asStr(row.previous_md),
      proposedMarkdown: asStr(row.proposed_md),
      status: 'pending',
      requestedBy: asStr(row.requested_by),
      createdAt: asNum(row.created_at),
    }))
  }

  /** What the owner wrote or changed themselves. */
  save(slug: string | undefined, input: { readonly name: string, readonly description: string, readonly triggers: readonly string[], readonly stepsMarkdown: string }): SkillEntry {
    if (input.name.trim() === '' || input.stepsMarkdown.trim() === '') throw new Error('A playbook needs a name and its steps.')
    const known = slug === undefined ? undefined : this.listSkills().find(skill => skill.slug === slug)
    if (slug !== undefined && known === undefined) throw new Error('This playbook is gone.')
    const other = this.called(input.name)
    if (other !== undefined && other.slug !== known?.slug) throw new Error(`There is a playbook "${other.name}" already.`)
    const folder = known?.slug ?? this.freeSlug(input.name)
    const path = join(this.skillsDir, folder, 'SKILL.md')
    const rendered = renderSkillMd(input)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, rendered, 'utf8')
    return parseSkillMd(folder, rendered, path)
  }

  /** The playbook with this name. Its folder may still have an older name. */
  private called(name: string): SkillEntry | undefined { return this.listSkills().find(skill => slugify(skill.name) === slugify(name)) }

  private freeSlug(name: string): string {
    const slug = slugify(name)
    let free = slug
    for (let i = 2; existsSync(join(this.skillsDir, free, 'SKILL.md')); i += 1) free = `${slug.slice(0, 44)}-${i}`
    return free
  }

  remove(slug: string): boolean {
    const known = this.listSkills().find(skill => skill.slug === slug)
    if (known === undefined) return false
    rmSync(dirname(known.path), { recursive: true, force: true })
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
