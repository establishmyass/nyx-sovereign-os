/**
 * SQLite persistence layer for Sovereign Forge dynamic tools.
 * @module @nyx-os/forge/store
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ForgeValidationError } from './executor.ts'
import type { ForgedToolInput, ForgedToolKind, ForgedToolParameter, ForgedToolRecord, ForgedToolSpec } from './types.ts'

interface RawForgedRow {
  readonly name: string
  readonly description: string
  readonly kind: string
  readonly parameters_json: string
  readonly spec_json: string
  readonly enabled: number
  readonly version: number
  readonly total_calls: number
  readonly success_calls: number
  readonly failed_calls: number
  readonly avg_latency_ms: number
  readonly last_error: string
  readonly quarantined_reason: string
  readonly created_at: number
  readonly updated_at: number
}

function readRawRow(raw: object): RawForgedRow {
  const row = raw as Record<string, unknown>
  return {
    name: typeof row.name === 'string' ? row.name : '',
    description: typeof row.description === 'string' ? row.description : '',
    kind: typeof row.kind === 'string' ? row.kind : 'http-json',
    parameters_json: typeof row.parameters_json === 'string' ? row.parameters_json : '{}',
    spec_json: typeof row.spec_json === 'string' ? row.spec_json : '{}',
    enabled: typeof row.enabled === 'number' ? row.enabled : 0,
    version: typeof row.version === 'number' ? row.version : 1,
    total_calls: typeof row.total_calls === 'number' ? row.total_calls : 0,
    success_calls: typeof row.success_calls === 'number' ? row.success_calls : 0,
    failed_calls: typeof row.failed_calls === 'number' ? row.failed_calls : 0,
    avg_latency_ms: typeof row.avg_latency_ms === 'number' ? row.avg_latency_ms : 0,
    last_error: typeof row.last_error === 'string' ? row.last_error : '',
    quarantined_reason: typeof row.quarantined_reason === 'string' ? row.quarantined_reason : '',
    created_at: typeof row.created_at === 'number' ? row.created_at : 0,
    updated_at: typeof row.updated_at === 'number' ? row.updated_at : 0,
  }
}

function rowToRecord(row: RawForgedRow): ForgedToolRecord {
  const kind: ForgedToolKind = row.kind === 'shell-template' ? 'shell-template' : 'http-json'
  const parameters = JSON.parse(row.parameters_json) as Readonly<Record<string, ForgedToolParameter>>
  const spec = JSON.parse(row.spec_json) as ForgedToolSpec
  return {
    name: row.name,
    description: row.description,
    kind,
    parameters,
    spec,
    enabled: row.enabled === 1,
    version: row.version,
    totalCalls: row.total_calls,
    successCalls: row.success_calls,
    failedCalls: row.failed_calls,
    avgLatencyMs: Number(row.avg_latency_ms.toFixed(2)),
    lastError: row.last_error,
    quarantinedReason: row.quarantined_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** Durable `node:sqlite` store for dynamically forged tools with empirical drift telemetry. */
export class ForgeStore {
  private readonly db: DatabaseSync

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS forged_tools (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        kind TEXT NOT NULL,
        parameters_json TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        version INTEGER NOT NULL DEFAULT 1,
        total_calls INTEGER NOT NULL DEFAULT 0,
        success_calls INTEGER NOT NULL DEFAULT 0,
        failed_calls INTEGER NOT NULL DEFAULT 0,
        avg_latency_ms REAL NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        quarantined_reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
    this.ensureTelemetryColumns()
  }

  private ensureTelemetryColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(forged_tools)').all() as { name?: string }[]
    const names = new Set(columns.map(col => col.name ?? ''))
    const additions: readonly [string, string][] = [
      ['version', 'INTEGER NOT NULL DEFAULT 1'],
      ['total_calls', 'INTEGER NOT NULL DEFAULT 0'],
      ['success_calls', 'INTEGER NOT NULL DEFAULT 0'],
      ['failed_calls', 'INTEGER NOT NULL DEFAULT 0'],
      ['avg_latency_ms', 'REAL NOT NULL DEFAULT 0'],
      ['last_error', 'TEXT NOT NULL DEFAULT \'\''],
      ['quarantined_reason', 'TEXT NOT NULL DEFAULT \'\''],
    ]
    for (const [col, def] of additions) {
      if (!names.has(col)) {
        this.db.exec(`ALTER TABLE forged_tools ADD COLUMN ${col} ${def}`)
      }
    }
  }

  /**
   * Insert or update a forged tool definition, bumping `version` on replacement.
   * @param input - validated tool definition.
   * @returns persisted record.
   */
  upsert(input: ForgedToolInput): ForgedToolRecord {
    const now = Date.now()
    const existing = this.get(input.name)
    const enabled = input.enabled ?? existing?.enabled ?? true
    const createdAt = existing?.createdAt ?? now
    this.db.prepare(`
      INSERT INTO forged_tools (name, description, kind, parameters_json, spec_json, enabled, version, quarantined_reason, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, '', ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        description = excluded.description,
        kind = excluded.kind,
        parameters_json = excluded.parameters_json,
        spec_json = excluded.spec_json,
        enabled = excluded.enabled,
        version = forged_tools.version + 1,
        quarantined_reason = CASE WHEN excluded.enabled = 1 THEN '' ELSE forged_tools.quarantined_reason END,
        updated_at = excluded.updated_at
    `).run(
      input.name,
      input.description.trim(),
      input.kind,
      JSON.stringify(input.parameters),
      JSON.stringify(input.spec),
      enabled ? 1 : 0,
      createdAt,
      now,
    )
    const saved = this.get(input.name)
    if (saved === undefined) {
      throw new ForgeValidationError(`Failed to persist forged tool "${input.name}".`)
    }
    return saved
  }

  /**
   * Read one forged tool by name.
   * @param name - tool identifier.
   * @returns persisted record or `undefined`.
   */
  get(name: string): ForgedToolRecord | undefined {
    const row = this.db.prepare('SELECT * FROM forged_tools WHERE name = ?').get(name) as object | undefined
    return row === undefined ? undefined : rowToRecord(readRawRow(row))
  }

  /**
   * List all forged tools ordered by name.
   * @returns stored tool records.
   */
  list(): ForgedToolRecord[] {
    const rows = this.db.prepare('SELECT * FROM forged_tools ORDER BY name ASC').all()
    return rows.map(row => rowToRecord(readRawRow(row)))
  }

  /**
   * Enable or disable an existing forged tool, clearing quarantine when re-enabled.
   * @param name - tool identifier.
   * @param enabled - desired active flag.
   * @returns updated record.
   */
  setEnabled(name: string, enabled: boolean): ForgedToolRecord {
    const existing = this.get(name)
    if (existing === undefined) {
      throw new ForgeValidationError(`Forged tool "${name}" does not exist.`)
    }
    const now = Date.now()
    const quarantinedReason = enabled ? '' : existing.quarantinedReason
    this.db.prepare('UPDATE forged_tools SET enabled = ?, quarantined_reason = ?, updated_at = ? WHERE name = ?').run(
      enabled ? 1 : 0,
      quarantinedReason,
      now,
      name,
    )
    return { ...existing, enabled, quarantinedReason, updatedAt: now }
  }

  /**
   * Record empirical invocation telemetry (outcome, latency EMA, and latest error summary).
   * @param name - forged tool identifier.
   * @param outcome - call result summary.
   * @returns updated record, or `undefined` if tool was deleted.
   */
  recordCallOutcome(
    name: string,
    outcome: { readonly ok: boolean; readonly latencyMs: number; readonly errorText?: string },
  ): ForgedToolRecord | undefined {
    const existing = this.get(name)
    if (existing === undefined) return undefined
    const totalCalls = existing.totalCalls + 1
    const successCalls = existing.successCalls + (outcome.ok ? 1 : 0)
    const failedCalls = existing.failedCalls + (outcome.ok ? 0 : 1)
    const boundedLatency = Math.max(0, outcome.latencyMs)
    const avgLatencyMs = existing.totalCalls === 0
      ? boundedLatency
      : existing.avgLatencyMs * 0.7 + boundedLatency * 0.3
    const lastError = outcome.ok ? existing.lastError : (outcome.errorText ?? 'execution failed').slice(0, 240)
    const now = Date.now()
    this.db.prepare(`
      UPDATE forged_tools
      SET total_calls = ?, success_calls = ?, failed_calls = ?, avg_latency_ms = ?, last_error = ?, updated_at = ?
      WHERE name = ?
    `).run(totalCalls, successCalls, failedCalls, avgLatencyMs, lastError, now, name)
    return this.get(name)
  }

  /**
   * Mark a drifting forged tool quarantined and disabled in SQLite.
   * @param name - forged tool identifier.
   * @param reason - human-readable drift reason.
   * @returns updated record.
   */
  quarantine(name: string, reason: string): ForgedToolRecord {
    const existing = this.get(name)
    if (existing === undefined) {
      throw new ForgeValidationError(`Forged tool "${name}" does not exist.`)
    }
    const now = Date.now()
    const trimmed = reason.trim().slice(0, 240)
    this.db.prepare('UPDATE forged_tools SET enabled = 0, quarantined_reason = ?, updated_at = ? WHERE name = ?')
      .run(trimmed, now, name)
    return { ...existing, enabled: false, quarantinedReason: trimmed, updatedAt: now }
  }

  /**
   * Permanently delete a forged tool by name.
   * @param name - tool identifier.
   * @returns `true` if a row was deleted.
   */
  delete(name: string): boolean {
    const info = this.db.prepare('DELETE FROM forged_tools WHERE name = ?').run(name)
    return Number(info.changes) > 0
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close()
  }
}
