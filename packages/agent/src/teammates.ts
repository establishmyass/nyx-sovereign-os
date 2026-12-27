/**
 * The helpers that stay. They are a family in one home: all of them share the workspace, the browser and what is known
 * about the owner. Each has a name, a job, a face, a chat, the tools that it may use and a limit for the day.
 * @module @nyx-os/agent/teammates
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { ModelRoleId } from '@nyx-os/router'

type SqlRow = Record<string, SQLOutputValue>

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
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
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
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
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
        daily_budget_usd REAL NOT NULL DEFAULT 5.0,
        spent_today_usd REAL NOT NULL DEFAULT 0.0,
        spent_day_key TEXT NOT NULL,
        handoff_targets_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
    `)
    this.movedFromHome = (this.db.prepare("SELECT name FROM teammates WHERE role = 'private-local' ORDER BY created_at ASC").all() as SqlRow[]).map(row => asStr(row.name))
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
    let id = sanitizeSlug(input.id || input.name)
    // Two names can look the same without their accents. The second helper must not take the place of the first.
    for (let i = 2; !input.id && (this.get(id)?.name ?? input.name).trim().toLowerCase() !== input.name.trim().toLowerCase(); i += 1) id = `${sanitizeSlug(input.name).slice(0, 32)}-${i}`
    const existing = this.get(id)
    const now = Date.now()
    const day = this.today()
    const ws = input.workspaceSubdir ?? existing?.workspaceSubdir ?? `teammates/${id}`
    const allowedTools = input.allowedTools ?? existing?.allowedTools ?? []
    const handoffTargets = input.handoffTargets ?? existing?.handoffTargets ?? []
    const dailyBudgetUsd = input.dailyBudgetUsd ?? existing?.dailyBudgetUsd ?? 5.0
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
