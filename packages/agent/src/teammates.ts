/**
 * Persistent Named Teammates (multi-bot crew) with isolated workspaces, browser profile dirs,
 * tool allowlists, handoff allowlists with hop ceilings, and daily spend budgets.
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
  readonly browserProfileDir: string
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
  readonly browserProfileDir?: string
  readonly allowedTools?: readonly string[]
  readonly dailyBudgetUsd?: number
  readonly handoffTargets?: readonly string[]
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10)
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

export class TeammateStore {
  private readonly db: DatabaseSync
  private closed = false
  /** The names of the helpers that thought on the owner's computer until this start. The owner hears about it, because their words go to the usual AI model now. */
  readonly movedFromHome: readonly string[]

  constructor(dbPath: string = ':memory:') {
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
    this.db.exec("UPDATE teammates SET role = 'companion' WHERE role = 'private-local'")
  }

  private rowToRecord(row: SqlRow): TeammateRecord {
    const day = todayKey()
    const rowDay = asStr(row.spent_day_key)
    return {
      id: asStr(row.id),
      name: asStr(row.name),
      role: (asStr(row.role) || 'coordinator') as ModelRoleId,
      personaPrompt: asStr(row.persona_prompt),
      workspaceSubdir: asStr(row.workspace_subdir),
      browserProfileDir: asStr(row.browser_profile_dir),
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
    const day = todayKey()
    const ws = input.workspaceSubdir ?? existing?.workspaceSubdir ?? `teammates/${id}`
    const bp = input.browserProfileDir ?? existing?.browserProfileDir ?? `browser-profiles/${id}`
    const allowedTools = input.allowedTools ?? existing?.allowedTools ?? []
    const handoffTargets = input.handoffTargets ?? existing?.handoffTargets ?? []
    const dailyBudgetUsd = input.dailyBudgetUsd ?? existing?.dailyBudgetUsd ?? 5.0
    this.db.prepare(`
      INSERT INTO teammates (
        id, name, role, persona_prompt, workspace_subdir, browser_profile_dir,
        allowed_tools_json, daily_budget_usd, spent_today_usd, spent_day_key,
        handoff_targets_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        persona_prompt = excluded.persona_prompt,
        workspace_subdir = excluded.workspace_subdir,
        browser_profile_dir = excluded.browser_profile_dir,
        allowed_tools_json = excluded.allowed_tools_json,
        daily_budget_usd = excluded.daily_budget_usd,
        handoff_targets_json = excluded.handoff_targets_json
    `).run(
      id,
      input.name.trim(),
      input.role,
      input.personaPrompt.trim(),
      ws,
      bp,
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
    this.db.prepare('UPDATE teammates SET spent_today_usd = ?, spent_day_key = ? WHERE id = ?').run(next, todayKey(), id)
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
