/**
 * What stays on disk: plugins, and drafts that wait for a yes.
 * @module @nyx-os/forge/store
 */

import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { openPrivateDatabase } from '@nyx-os/kernel'
import type { ActionDraftRecord, ActionDraftStatus, StageDraftInput } from './drafts.ts'
import { ForgeValidationError } from './checks.ts'
import { DeliveryJournal } from './delivery.ts'
import type { McpServerConfig, McpServerRecord, McpToolDescriptor, McpTransportKind } from './mcp.ts'

/** A tool that she made from a template in an earlier version, with the command or the address that it called. */
export interface ToolFromBefore {
  readonly name: string
  readonly about: string
  readonly does: string
}

function whatItDid(specJson: string): string {
  try {
    const { command, method, url, bodyTemplate } = JSON.parse(specJson) as Record<string, unknown>
    return typeof command === 'string' ? command : [`${String(method ?? 'GET')} ${String(url ?? '')}`, ...(typeof bodyTemplate === 'string' ? [bodyTemplate] : [])].join('\n')
  } catch {
    return ''
  }
}

export class ForgeStore {
  private readonly db: DatabaseSync
  readonly delivery: DeliveryJournal

  constructor(dbPath: string) {
    this.db = openPrivateDatabase(dbPath)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_servers (
        name TEXT PRIMARY KEY,
        transport TEXT NOT NULL,
        config_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        tools_json TEXT NOT NULL DEFAULT '[]',
        last_sync_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        waiting_json TEXT NOT NULL DEFAULT ''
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
    // Legacy drafts may belong to any bot. Do not guess from their title, payload or sender.
    if (!this.db.prepare('PRAGMA table_info(action_drafts)').all().some(row => row.name === 'bot')) {
      this.db.exec('ALTER TABLE action_drafts ADD COLUMN bot TEXT')
    }
    if (!this.db.prepare('PRAGMA table_info(action_drafts)').all().some(row => row.name === 'requires_review')) {
      this.db.exec('ALTER TABLE action_drafts ADD COLUMN requires_review INTEGER NOT NULL DEFAULT 0')
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS action_drafts_bot_time ON action_drafts(bot, created_at DESC)')
    this.delivery = new DeliveryJournal(this.db)
    const columns = this.db.prepare('PRAGMA table_info(mcp_servers)').all() as { name?: string }[]
    if (!columns.some(({ name }) => name === 'waiting_json')) this.db.exec("ALTER TABLE mcp_servers ADD COLUMN waiting_json TEXT NOT NULL DEFAULT ''")
  }

  /**
   * The tools of hers that were on when templates went. Nothing runs them any more. Their table stays as it is, so that
   * a way back to an earlier version loses nothing, and a new home never gets one.
   */
  toolsFromBefore(): ToolFromBefore[] {
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'forged_tools'").get() === undefined) return []
    const rows = this.db.prepare('SELECT name, description, spec_json FROM forged_tools WHERE enabled = 1 ORDER BY name ASC').all() as Record<string, unknown>[]
    return rows.map(row => ({ name: String(row.name), about: String(row.description), does: whatItDid(String(row.spec_json)) }))
  }

  upsertMcpServer(input: {
    readonly name: string
    readonly transport: McpTransportKind
    readonly config: McpServerConfig
    readonly enabled?: boolean
    readonly tools?: readonly McpToolDescriptor[]
    readonly waiting?: readonly McpToolDescriptor[] | undefined
    readonly lastError?: string
  }): McpServerRecord {
    const now = Date.now()
    const enabled = input.enabled ?? true
    const tools = input.tools ?? []
    const lastError = (input.lastError ?? '').slice(0, 400)
    this.db.prepare(`
      INSERT INTO mcp_servers (name, transport, config_json, enabled, tools_json, last_sync_at, last_error, waiting_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        transport = excluded.transport,
        config_json = excluded.config_json,
        enabled = excluded.enabled,
        tools_json = excluded.tools_json,
        last_sync_at = excluded.last_sync_at,
        last_error = excluded.last_error,
        waiting_json = excluded.waiting_json
    `).run(input.name, input.transport, JSON.stringify(input.config), enabled ? 1 : 0, JSON.stringify(tools), now, lastError, input.waiting === undefined ? '' : JSON.stringify(input.waiting))
    const saved = this.getMcpServer(input.name)
    if (saved === undefined) throw new ForgeValidationError(`Failed to save MCP server "${input.name}".`)
    return saved
  }

  getMcpServer(name: string): McpServerRecord | undefined {
    const raw = this.db.prepare('SELECT * FROM mcp_servers WHERE name = ?').get(name) as Record<string, unknown> | undefined
    if (raw === undefined) return undefined
    const transport: McpTransportKind = raw.transport === 'http' ? 'http' : 'stdio'
    const waiting = typeof raw.waiting_json === 'string' && raw.waiting_json !== '' ? JSON.parse(raw.waiting_json) as McpToolDescriptor[] : undefined
    return {
      name: typeof raw.name === 'string' ? raw.name : '',
      transport,
      config: JSON.parse(typeof raw.config_json === 'string' ? raw.config_json : '{}') as McpServerConfig,
      enabled: raw.enabled === 1,
      tools: JSON.parse(typeof raw.tools_json === 'string' ? raw.tools_json : '[]') as McpToolDescriptor[],
      lastSyncAt: typeof raw.last_sync_at === 'number' ? raw.last_sync_at : 0,
      lastError: typeof raw.last_error === 'string' ? raw.last_error : '',
      ...(waiting === undefined ? {} : { waiting }),
    }
  }

  /** The prompt needs a few handles, never credentials or the full tools_json field. */
  pluginHints(): string {
    const rows = this.db.prepare('SELECT name FROM mcp_servers WHERE enabled = 1 ORDER BY name LIMIT 5').all()
    return rows.slice(0, 4).map(row => String(row.name).slice(0, 56)).join(', ') + (rows.length > 4 ? ', …' : '')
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

  createDraft(input: StageDraftInput, bot: string = '', requiresReview = false): ActionDraftRecord {
    const id = `drf_${randomUUID().slice(0, 8)}`
    const now = Date.now()
    const payloadJson = JSON.stringify(input.payload)
    this.db.prepare(`
      INSERT INTO action_drafts (id, kind, title, target, payload_json, status, edited_payload_json, result_output, created_at, decided_at, decided_by, bot, requires_review)
      VALUES (?, ?, ?, ?, ?, 'pending', '', '', ?, NULL, '', ?, ?)
    `).run(id, input.kind, input.title.slice(0, 200), input.target.slice(0, 200), payloadJson, now, bot, requiresReview ? 1 : 0)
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
      requiresReview: raw.requires_review === 1,
      bot: typeof raw.bot === 'string' ? raw.bot : null,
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

  listDrafts(status?: ActionDraftStatus, bot?: string): ActionDraftRecord[] {
    // Scope before pagination so work by one bot cannot push another's drafts out of view.
    const rows = this.db.prepare(`SELECT id FROM action_drafts WHERE (? IS NULL OR status = ?)
      AND (? IS NULL OR bot = ?) ORDER BY created_at DESC LIMIT 100`)
      .all(status ?? null, status ?? null, bot ?? null, bot ?? null)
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
    this.db.prepare(`UPDATE action_drafts SET status = 'pending', result_output = 'Nyx stopped during this operation.' WHERE ${stuck} AND kind LIKE 'calendar:%'`).run()
    this.db.prepare(`UPDATE action_drafts SET status = 'failed', result_output = 'Nyx stopped while this went out. It may or may not have worked, so look there first.' WHERE ${stuck}`).run()
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close()
  }
}
