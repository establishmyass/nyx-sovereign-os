/**
 * SQLite persistence layer for Sovereign Forge dynamic tools.
 * @module @nyx-os/forge/store
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ActionDraftRecord, ActionDraftStatus, StageDraftInput } from './drafts.ts'
import { ForgeValidationError } from './executor.ts'
import type { McpServerConfig, McpServerRecord, McpToolDescriptor, McpTransportKind } from './mcp.ts'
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

      CREATE TABLE IF NOT EXISTS mcp_servers (
        name TEXT PRIMARY KEY,
        transport TEXT NOT NULL,
        config_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        tools_json TEXT NOT NULL DEFAULT '[]',
        last_sync_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS action_drafts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        target TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        edited_payload_json TEXT NOT NULL DEFAULT '',
        result_output TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by TEXT NOT NULL DEFAULT ''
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

  upsertMcpServer(input: {
    readonly name: string
    readonly transport: McpTransportKind
    readonly config: McpServerConfig
    readonly enabled?: boolean
    readonly tools?: readonly McpToolDescriptor[]
    readonly lastError?: string
  }): McpServerRecord {
    const now = Date.now()
    const enabled = input.enabled ?? true
    const tools = input.tools ?? []
    const lastError = (input.lastError ?? '').slice(0, 400)
    this.db.prepare(`
      INSERT INTO mcp_servers (name, transport, config_json, enabled, tools_json, last_sync_at, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        transport = excluded.transport,
        config_json = excluded.config_json,
        enabled = excluded.enabled,
        tools_json = excluded.tools_json,
        last_sync_at = excluded.last_sync_at,
        last_error = excluded.last_error
    `).run(input.name, input.transport, JSON.stringify(input.config), enabled ? 1 : 0, JSON.stringify(tools), now, lastError)
    const saved = this.getMcpServer(input.name)
    if (saved === undefined) throw new ForgeValidationError(`Failed to save MCP server "${input.name}".`)
    return saved
  }

  getMcpServer(name: string): McpServerRecord | undefined {
    const raw = this.db.prepare('SELECT * FROM mcp_servers WHERE name = ?').get(name) as Record<string, unknown> | undefined
    if (raw === undefined) return undefined
    const transport: McpTransportKind = raw.transport === 'http' ? 'http' : 'stdio'
    return {
      name: typeof raw.name === 'string' ? raw.name : '',
      transport,
      config: JSON.parse(typeof raw.config_json === 'string' ? raw.config_json : '{}') as McpServerConfig,
      enabled: raw.enabled === 1,
      tools: JSON.parse(typeof raw.tools_json === 'string' ? raw.tools_json : '[]') as McpToolDescriptor[],
      lastSyncAt: typeof raw.last_sync_at === 'number' ? raw.last_sync_at : 0,
      lastError: typeof raw.last_error === 'string' ? raw.last_error : '',
    }
  }

  listMcpServers(): McpServerRecord[] {
    const rows = this.db.prepare('SELECT name FROM mcp_servers ORDER BY name ASC').all() as { name?: string }[]
    const out: McpServerRecord[] = []
    for (const r of rows) {
      if (typeof r.name === 'string') {
        const rec = this.getMcpServer(r.name)
        if (rec !== undefined) out.push(rec)
      }
    }
    return out
  }

  deleteMcpServer(name: string): boolean {
    const info = this.db.prepare('DELETE FROM mcp_servers WHERE name = ?').run(name)
    return Number(info.changes) > 0
  }

  createDraft(input: StageDraftInput): ActionDraftRecord {
    const id = `drf_${randomUUID().slice(0, 8)}`
    const now = Date.now()
    const payloadJson = JSON.stringify(input.payload)
    this.db.prepare(`
      INSERT INTO action_drafts (id, kind, title, target, payload_json, status, edited_payload_json, result_output, created_at, decided_at, decided_by)
      VALUES (?, ?, ?, ?, ?, 'pending', '', '', ?, NULL, '')
    `).run(id, input.kind, input.title.slice(0, 200), input.target.slice(0, 200), payloadJson, now)
    const saved = this.getDraft(id)
    if (saved === undefined) throw new ForgeValidationError('Failed to stage draft.')
    return saved
  }

  getDraft(id: string): ActionDraftRecord | undefined {
    const raw = this.db.prepare('SELECT * FROM action_drafts WHERE id = ?').get(id) as Record<string, unknown> | undefined
    if (raw === undefined) return undefined
    const status = (typeof raw.status === 'string' ? raw.status : 'pending') as ActionDraftStatus
    const decidedAt = typeof raw.decided_at === 'number' ? raw.decided_at : undefined
    return {
      id: typeof raw.id === 'string' ? raw.id : '',
      kind: typeof raw.kind === 'string' ? raw.kind : '',
      title: typeof raw.title === 'string' ? raw.title : '',
      target: typeof raw.target === 'string' ? raw.target : '',
      payloadJson: typeof raw.payload_json === 'string' ? raw.payload_json : '{}',
      status,
      editedPayloadJson: typeof raw.edited_payload_json === 'string' ? raw.edited_payload_json : '',
      resultOutput: typeof raw.result_output === 'string' ? raw.result_output : '',
      createdAt: typeof raw.created_at === 'number' ? raw.created_at : 0,
      ...(decidedAt === undefined ? {} : { decidedAt }),
      decidedBy: typeof raw.decided_by === 'string' ? raw.decided_by : '',
    }
  }

  listDrafts(status?: ActionDraftStatus): ActionDraftRecord[] {
    const rows = status === undefined
      ? this.db.prepare('SELECT id FROM action_drafts ORDER BY created_at DESC LIMIT 100').all() as { id?: string }[]
      : this.db.prepare('SELECT id FROM action_drafts WHERE status = ? ORDER BY created_at DESC LIMIT 100').all(status) as { id?: string }[]
    const out: ActionDraftRecord[] = []
    for (const r of rows) {
      if (typeof r.id === 'string') {
        const rec = this.getDraft(r.id)
        if (rec !== undefined) out.push(rec)
      }
    }
    return out
  }

  updateDraftDecision(
    id: string,
    patch: {
      readonly status: ActionDraftStatus
      readonly editedPayloadJson?: string
      readonly resultOutput?: string
      readonly decidedBy: string
    },
  ): ActionDraftRecord | undefined {
    const now = Date.now()
    this.db.prepare(`
      UPDATE action_drafts
      SET status = ?, edited_payload_json = COALESCE(?, edited_payload_json),
          result_output = COALESCE(?, result_output), decided_at = ?, decided_by = ?
      WHERE id = ?
    `).run(patch.status, patch.editedPayloadJson ?? null, patch.resultOutput ?? null, now, patch.decidedBy, id)
    return this.getDraft(id)
  }

  /** Take a waiting draft for a decision. False if somebody has decided it already. */
  claimDraft(id: string, decidedBy: string): boolean {
    const claimed = this.db.prepare(`
      UPDATE action_drafts SET status = 'approved', result_output = '', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'
    `).run(Date.now(), decidedBy, id)
    return Number(claimed.changes) === 1
  }

  /** After a stop in the middle of one, nobody can tell how far it came. An event can't be added twice, but a mail could be sent twice. */
  freeStuckDrafts(): void {
    const stuck = "status = 'approved' AND COALESCE(result_output, '') = ''"
    this.db.prepare(`UPDATE action_drafts SET status = 'pending', result_output = 'Nyx stopped while she did this.' WHERE ${stuck} AND kind LIKE 'calendar:%'`).run()
    this.db.prepare(`UPDATE action_drafts SET status = 'failed', result_output = 'Nyx stopped while this went out. It may or may not have worked, so look there first.' WHERE ${stuck}`).run()
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close()
  }
}
