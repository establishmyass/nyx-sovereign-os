/**
 * Persistent bots have their own library, memory and browser. File tools and shell commands
 * use a shared workspace, so the default tool set deliberately leaves them out.
 * @module @nyx-os/agent/teammates
 */

import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { openPrivateDatabase, helperOfChat } from '@nyx-os/kernel'
import type { ModelRoleId } from '@nyx-os/router'

type SqlRow = Record<string, SQLOutputValue>

export const DEFAULT_BOT_TOOLS = [
  'web_search', 'web_fetch', 'artifact_publish', 'tracker_make', 'tracker_change', 'library_look',
  'memory_remember', 'memory_recall', 'memory_learn', 'memory_supersede', 'memory_history', 'memory_profile',
  'memory_commitment_add', 'memory_commitment_list', 'memory_commitment_done', 'memory_entity_link', 'memory_entity_graph',
] as const

export interface TeammateRecord {
  readonly id: string
  readonly name: string
  readonly role: ModelRoleId
  readonly personaPrompt: string
  readonly workspaceSubdir: string
  readonly allowedTools: readonly string[]
  readonly dailyBudgetUsd: number
  readonly spentTodayUsd: number
  readonly spentDayKey: string
  readonly handoffTargets: readonly string[]
  readonly createdAt: number
}

export interface UpsertTeammateInput {
  readonly id?: string
  readonly name: string
  readonly role: ModelRoleId
  readonly personaPrompt: string
  readonly workspaceSubdir?: string
  readonly allowedTools?: readonly string[]
  /** Omit to keep an existing cap. New bots and explicit zero have no bot-level cap. */
  readonly dailyBudgetUsd?: number
  readonly handoffTargets?: readonly string[]
}

function asStr(v: SQLOutputValue | undefined): string {
  return typeof v === 'string' ? v : ''
}

function asNum(v: SQLOutputValue | undefined): number {
  return typeof v === 'number' ? v : 0
}

function parseList(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    // An intentionally empty list grants every target. Corrupted data must fail closed.
    return Array.isArray(parsed) && parsed.every(value => typeof value === 'string') ? parsed as string[] : ['(invalid)']
  } catch {
    return ['(invalid)']
  }
}

function sanitizeSlug(raw: string): string {
  return raw.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[đĐ]/g, 'd').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || `bot-${randomUUID().slice(0, 6)}`
}

/** The only tools that a helper may use, by the names of today. Nothing when it may use all. */
export const toolsOfHelper = ({ allowedTools }: Pick<TeammateRecord, 'allowedTools'>): readonly string[] | undefined =>
  allowedTools.length === 0 ? undefined : allowedTools.map(tool => tool === 'browser_cdp' ? 'browser' : tool)

/** The helper that a message is for, because it names one: "@Scout look this up", or "Scout, look this up". */
export function namedIn<Known extends Pick<TeammateRecord, 'name'>>(message: string, helpers: readonly Known[]): Known | undefined {
  const words = message.trim().toLowerCase()
  // Chinese puts no space around a name. In other scripts "@scouting" isn't Scout, and "me@scout.com" is an address.
  const goesOn = (sign: string): boolean => /[\p{L}\p{N}_]/u.test(sign) && !/\p{Script=Han}/u.test(sign)
  const isMeant = (name: string): boolean => {
    if (words.startsWith(name) && /^\s*[,:，：]/.test(words.slice(name.length))) return true
    for (let at = words.indexOf('@' + name); at >= 0; at = words.indexOf('@' + name, at + 1)) {
      if (!goesOn(words.charAt(at - 1)) && !goesOn(words.charAt(at + 1 + name.length))) return true
    }
    return false
  }
  return helpers.toSorted((a, b) => b.name.length - a.name.length).find(({ name }) => name.trim() !== '' && isMeant(name.trim().toLowerCase()))
}

export class TeammateStore {
  private readonly db: DatabaseSync
  private closed = false
  /** The names of the helpers that thought on the owner's computer until this start. The owner hears about it, because their words go to the usual AI model now. */
  readonly movedFromHome: readonly string[]

  /**
   * Nobody reads `browser_profile_dir`. Older versions of Nyx want it to be there.
   * @param today the owner's day, with which the limit of a helper starts again, like the one for all of them
   */
  constructor(dbPath: string, private readonly today: () => string) {
    this.db = openPrivateDatabase(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS teammates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        persona_prompt TEXT NOT NULL,
        workspace_subdir TEXT NOT NULL,
        browser_profile_dir TEXT NOT NULL,
        allowed_tools_json TEXT NOT NULL DEFAULT '[]',
        daily_budget_usd REAL NOT NULL DEFAULT 0,
        spent_today_usd REAL NOT NULL DEFAULT 0.0,
        spent_day_key TEXT NOT NULL,
        handoff_targets_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
    `)
    this.reserveDeletedIds()
    this.movedFromHome = (this.db.prepare("SELECT name FROM teammates WHERE role = 'private-local' ORDER BY created_at ASC").all() as SqlRow[]).map(row => asStr(row.name))
  }

  /** Chats, memory, plans and folders outlive a bot. Reserve its ID in the same transaction as deletion. */
  private reserveDeletedIds(): void {
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='retired_teammates'").get()) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS retired_teammates (id TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS retire_teammate AFTER DELETE ON teammates BEGIN
          INSERT OR IGNORE INTO retired_teammates (id) VALUES (old.id);
        END;
      `)
      // One-time upgrade. A standalone TeammateStore may not have session tables.
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sessions'").get()) {
        const retire = this.db.prepare('INSERT OR IGNORE INTO retired_teammates (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM teammates WHERE id = ?)')
        for (const row of this.db.prepare("SELECT id FROM sessions WHERE id GLOB 'app-with-*' OR id GLOB 'tm:*'").iterate()) {
          const id = helperOfChat(asStr(row.id))
          if (id) retire.run(id, id)
        }
      }
      if (this.db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='helper_id'").get()) {
        this.db.exec("INSERT OR IGNORE INTO retired_teammates (id) SELECT DISTINCT helper_id FROM messages WHERE helper_id <> '' AND helper_id NOT IN (SELECT id FROM teammates)")
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Let them go on with the usual AI model. Call it when it is noted who they are, so that the owner surely hears about it. */
  leaveHome(): void { this.db.exec("UPDATE teammates SET role = 'companion' WHERE role = 'private-local'") }

  private rowToRecord(row: SqlRow): TeammateRecord {
    const day = this.today()
    const rowDay = asStr(row.spent_day_key)
    return {
      id: asStr(row.id),
      name: asStr(row.name),
      role: (asStr(row.role) || 'coordinator') as ModelRoleId,
      personaPrompt: asStr(row.persona_prompt),
      workspaceSubdir: asStr(row.workspace_subdir),
      allowedTools: parseList(asStr(row.allowed_tools_json)),
      dailyBudgetUsd: asNum(row.daily_budget_usd),
      spentTodayUsd: rowDay === day ? asNum(row.spent_today_usd) : 0,
      spentDayKey: day,
      handoffTargets: parseList(asStr(row.handoff_targets_json)),
      createdAt: asNum(row.created_at),
    }
  }

  upsert(input: UpsertTeammateInput): TeammateRecord {
    // New bot IDs must not collide with the private memory of the main bot or the app's "--" chat separator.
    const slug = sanitizeSlug(input.id || input.name)
    const base = input.id ? slug : /^(?:primary|nyx)$/.test(slug) ? `bot-${slug}` : slug.replace(/-{2,}/g, '-')
    let id = base
    const retired = this.db.prepare('SELECT 1 FROM retired_teammates WHERE id = ?')
    if (input.id && retired.get(id)) throw new Error('This bot was deleted. Create a new bot without an id.')
    // Distinct names can share a slug. Never take over another bot or its old data.
    for (let i = 2; !input.id; i += 1) {
      const current = this.get(id)
      if (!retired.get(id) && (!current || current.name.toLowerCase() === input.name.trim().toLowerCase())) break
      id = `${base.slice(0, 32).replace(/-+$/, '')}-${i}`
    }
    const existing = this.get(id)
    const now = Date.now()
    const day = this.today()
    const ws = input.workspaceSubdir ?? existing?.workspaceSubdir ?? `teammates/${id}`
    const allowedTools = input.allowedTools ?? existing?.allowedTools ?? []
    const handoffTargets = input.handoffTargets ?? existing?.handoffTargets ?? []
    const dailyBudgetUsd = input.dailyBudgetUsd === undefined ? existing?.dailyBudgetUsd ?? 0 : input.dailyBudgetUsd
    if (!Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd < 0) throw new Error('Enter a nonnegative daily budget in dollars.')
    this.db.prepare(`
      INSERT INTO teammates (
        id, name, role, persona_prompt, workspace_subdir, browser_profile_dir,
        allowed_tools_json, daily_budget_usd, spent_today_usd, spent_day_key,
        handoff_targets_json, created_at
      ) VALUES (?, ?, ?, ?, ?, '', ?, ?, 0, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        persona_prompt = excluded.persona_prompt,
        workspace_subdir = excluded.workspace_subdir,
        allowed_tools_json = excluded.allowed_tools_json,
        daily_budget_usd = excluded.daily_budget_usd,
        handoff_targets_json = excluded.handoff_targets_json
    `).run(
      id,
      input.name.trim(),
      input.role,
      input.personaPrompt.trim(),
      ws,
      JSON.stringify(allowedTools),
      dailyBudgetUsd,
      day,
      JSON.stringify(handoffTargets),
      existing?.createdAt ?? now,
    )
    const saved = this.get(id)
    if (saved === undefined) throw new Error(`Failed to persist teammate "${id}".`)
    return saved
  }

  get(id: string): TeammateRecord | undefined {
    const row = this.db.prepare('SELECT * FROM teammates WHERE id = ?').get(id) as SqlRow | undefined
    return row === undefined ? undefined : this.rowToRecord(row)
  }

  list(): TeammateRecord[] {
    const rows = this.db.prepare('SELECT * FROM teammates ORDER BY created_at ASC').all() as SqlRow[]
    return rows.map(r => this.rowToRecord(r))
  }

  recordSpend(id: string, amountUsd: number): void {
    const existing = this.get(id)
    if (existing === undefined) return
    const next = existing.spentTodayUsd + Math.max(0, amountUsd)
    this.db.prepare('UPDATE teammates SET spent_today_usd = ?, spent_day_key = ? WHERE id = ?').run(next, this.today(), id)
  }

  delete(id: string): boolean {
    const info = this.db.prepare('DELETE FROM teammates WHERE id = ?').run(id)
    return Number(info.changes) > 0
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
