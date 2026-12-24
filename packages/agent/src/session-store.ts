/**
 * Durable SQLite WAL + FTS5 session store, scheduled autonomous tasks,
 * and smart context compaction for `@nyx-os/agent`.
 * @module @nyx-os/agent/session-store
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { LlmAttachment, LlmMessage, LlmToolCall } from '@nyx-os/llm'
import type { ModelRoleId } from '@nyx-os/router'
import type { ChatAudience } from './audience.ts'
import { computeNextCronRunMs } from './cron.ts'

type SqlRow = Record<string, SQLOutputValue>

export interface SessionRecord {
  readonly id: string
  readonly title: string
  readonly role: ModelRoleId
  readonly routeOverride?: string
  /** Who can read this conversation. Set when it starts, and never changed. */
  readonly audience: ChatAudience
  readonly createdAt: number
  readonly updatedAt: number
}

export interface StoredMessageRecord {
  readonly id: number
  readonly sessionId: string
  readonly role: LlmMessage['role']
  readonly content: string
  readonly attachments?: readonly LlmAttachment[]
  readonly thinking: string
  readonly toolCalls: readonly LlmToolCall[]
  readonly toolCallId?: string
  readonly toolName?: string
  readonly routeUsed?: string
  readonly createdAt: number
}

export type ScheduleKind = 'interval' | 'cron' | 'once'

export interface ScheduledTaskRecord {
  readonly id: string
  readonly sessionId: string
  readonly prompt: string
  readonly scheduleKind: ScheduleKind
  readonly cronExpr?: string
  readonly timezone: string
  readonly intervalMs: number
  readonly nextRunAt: number
  readonly enabled: boolean
  readonly lastRunAt?: number
  readonly lastStatus: string
  readonly createdAt: number
}

function asStr(v: SQLOutputValue | undefined): string {
  return typeof v === 'string' ? v : ''
}

function asAudience(v: SQLOutputValue | undefined): ChatAudience {
  return v === 'shared' || v === 'event' ? v : 'private'
}

function asNum(v: SQLOutputValue | undefined): number {
  return typeof v === 'number' ? v : 0
}

function parseToolCalls(raw: string): LlmToolCall[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed as LlmToolCall[] : []
  } catch {
    return []
  }
}

function parseAttachments(raw: string): LlmAttachment[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed as LlmAttachment[] : []
  } catch {
    return []
  }
}

export const TOOL_OUTPUT_PRUNE_CHARS = 8_192

/**
 * Compact conversation history without losing recent reasoning fidelity:
 * - Prunes tool outputs exceeding `maxToolOutputChars` and heavy base64 attachments on older messages.
 * - Folds messages older than `keepRecent` into a single concise context digest.
 */
export function compactMessagesForContext(
  messages: readonly LlmMessage[],
  options: {
    readonly keepRecent?: number
    readonly maxToolOutputChars?: number
  } = {},
): LlmMessage[] {
  const keepRecent = options.keepRecent ?? 18
  const maxToolOutputChars = options.maxToolOutputChars ?? TOOL_OUTPUT_PRUNE_CHARS

  const pruned = messages.map((msg, idx) => {
    const isOlder = idx < messages.length - 6
    let nextMsg = msg
    if (isOlder && msg.attachments !== undefined && msg.attachments.length > 0) {
      const { attachments: _dropped, ...rest } = msg
      nextMsg = rest
    }
    if (isOlder && nextMsg.role === 'tool' && nextMsg.content.length > maxToolOutputChars) {
      const head = nextMsg.content.slice(0, 1024)
      const tail = nextMsg.content.slice(-512)
      nextMsg = {
        ...nextMsg,
        content: `${head}\n...[compacted ${nextMsg.content.length - 1536} chars of older tool output]...\n${tail}`,
      }
    }
    return nextMsg
  })

  if (pruned.length <= keepRecent) return pruned

  const splitIdx = pruned.length - keepRecent
  const older = pruned.slice(0, splitIdx)
  const recent = pruned.slice(splitIdx)

  const summaryLines: string[] = []
  for (const msg of older.slice(-40)) {
    const label = msg.role === 'tool' ? `tool(${msg.toolName ?? 'call'})` : msg.role
    const snippet = msg.content.replace(/\s+/g, ' ').trim().slice(0, 180)
    if (snippet.length > 0) summaryLines.push(`- ${label}: ${snippet}`)
  }

  const folded: LlmMessage = {
    role: 'user',
    content: `[Compacted earlier conversation (${older.length} message(s))]\n${summaryLines.join('\n')}`,
  }
  return [folded, ...recent]
}

/**
 * Repair tool-call/tool-result pairing after context compaction or mid-turn process restarts
 * so OpenAI/DeepSeek/Anthropic/Gemini never reject sessions with orphan `tool` turns.
 */
export function repairToolTranscript(messages: readonly LlmMessage[]): LlmMessage[] {
  const out: LlmMessage[] = []
  let pendingIds: Map<string, string> | undefined

  const flushPending = (): void => {
    if (pendingIds === undefined) return
    for (const [id, name] of pendingIds.entries()) {
      out.push({
        role: 'tool',
        toolCallId: id,
        toolName: name,
        content: '[Tool execution interrupted before completion]',
      })
    }
    pendingIds = undefined
  }

  for (const msg of messages) {
    if (msg.role === 'tool') {
      if (pendingIds !== undefined && msg.toolCallId !== undefined && pendingIds.has(msg.toolCallId)) {
        pendingIds.delete(msg.toolCallId)
        out.push(msg)
        if (pendingIds.size === 0) pendingIds = undefined
      }
      continue
    }
    flushPending()
    out.push(msg)
    if (msg.role === 'assistant' && msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
      pendingIds = new Map(msg.toolCalls.map(call => [call.id, call.name]))
    }
  }
  flushPending()
  return out
}

export class AgentSessionStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(dbPath: string = ':memory:') {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'coordinator',
        route_override TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        thinking TEXT NOT NULL DEFAULT '',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        tool_call_id TEXT,
        tool_name TEXT,
        route_used TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id ASC);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        session_id UNINDEXED,
        message_id UNINDEXED
      );

      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        schedule_kind TEXT NOT NULL DEFAULT 'interval',
        cron_expr TEXT,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        interval_ms INTEGER NOT NULL,
        next_run_at INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        last_status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );
    `)
    this.ensureMigrations()
  }

  private ensureMigrations(): void {
    const msgCols = this.db.prepare('PRAGMA table_info(messages)').all() as { name?: string }[]
    if (!msgCols.some(c => c.name === 'attachments_json')) {
      this.db.exec("ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'")
    }
    const sessionCols = this.db.prepare('PRAGMA table_info(sessions)').all() as { name?: string }[]
    if (!sessionCols.some(c => c.name === 'audience')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN audience TEXT NOT NULL DEFAULT 'private'")
    }
    const taskCols = this.db.prepare('PRAGMA table_info(scheduled_tasks)').all() as { name?: string }[]
    const taskNames = new Set(taskCols.map(c => c.name ?? ''))
    if (!taskNames.has('schedule_kind')) {
      this.db.exec("ALTER TABLE scheduled_tasks ADD COLUMN schedule_kind TEXT NOT NULL DEFAULT 'interval'")
    }
    if (!taskNames.has('cron_expr')) {
      this.db.exec('ALTER TABLE scheduled_tasks ADD COLUMN cron_expr TEXT')
    }
    if (!taskNames.has('timezone')) {
      this.db.exec("ALTER TABLE scheduled_tasks ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC'")
    }
  }

  ensureSession(input: {
    readonly id?: string
    readonly title?: string
    readonly role?: ModelRoleId
    readonly routeOverride?: string
    readonly audience?: ChatAudience
  } = {}): SessionRecord {
    const id = input.id?.trim() || `ses_${randomUUID().slice(0, 8)}`
    const existing = this.getSession(id)
    if (existing !== undefined) return existing
    const now = Date.now()
    const title = input.title?.trim() || 'New Nyx Session'
    const role: ModelRoleId = input.role ?? 'coordinator'
    const audience = input.audience ?? 'private'
    this.db.prepare(`
      INSERT INTO sessions (id, title, role, route_override, audience, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, title, role, input.routeOverride ?? null, audience, now, now)
    return {
      id,
      title,
      role,
      ...(input.routeOverride === undefined ? {} : { routeOverride: input.routeOverride }),
      audience,
      createdAt: now,
      updatedAt: now,
    }
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SqlRow | undefined
    if (row === undefined) return undefined
    const routeOverride = typeof row.route_override === 'string' && row.route_override.length > 0
      ? row.route_override
      : undefined
    return {
      id: asStr(row.id),
      title: asStr(row.title),
      role: (asStr(row.role) || 'coordinator') as ModelRoleId,
      ...(routeOverride === undefined ? {} : { routeOverride }),
      audience: asAudience(row.audience),
      createdAt: asNum(row.created_at),
      updatedAt: asNum(row.updated_at),
    }
  }

  listSessions(limit: number = 50): SessionRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)))
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?').all(clamped) as SqlRow[]
    return rows.map((row) => {
      const routeOverride = typeof row.route_override === 'string' && row.route_override.length > 0
        ? row.route_override
        : undefined
      return {
        id: asStr(row.id),
        title: asStr(row.title),
        role: (asStr(row.role) || 'coordinator') as ModelRoleId,
        ...(routeOverride === undefined ? {} : { routeOverride }),
        audience: asAudience(row.audience),
        createdAt: asNum(row.created_at),
        updatedAt: asNum(row.updated_at),
      }
    })
  }

  updateSession(id: string, patch: { readonly title?: string; readonly role?: ModelRoleId; readonly routeOverride?: string | null }): SessionRecord | undefined {
    const current = this.getSession(id)
    if (current === undefined) return undefined
    const nextTitle = patch.title !== undefined ? patch.title.trim() || current.title : current.title
    const nextRole = patch.role ?? current.role
    const nextRoute = patch.routeOverride === null
      ? null
      : (patch.routeOverride !== undefined ? patch.routeOverride : (current.routeOverride ?? null))
    const now = Date.now()
    this.db.prepare(`
      UPDATE sessions SET title = ?, role = ?, route_override = ?, updated_at = ? WHERE id = ?
    `).run(nextTitle, nextRole, nextRoute, now, id)
    return this.getSession(id)
  }

  deleteSession(id: string): boolean {
    const info = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
    this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id)
    this.db.prepare('DELETE FROM messages_fts WHERE session_id = ?').run(id)
    return Number(info.changes) > 0
  }

  appendMessage(sessionId: string, msg: LlmMessage & { readonly routeUsed?: string }): StoredMessageRecord {
    const now = Date.now()
    const info = this.db.prepare(`
      INSERT INTO messages (session_id, role, content, attachments_json, thinking, tool_calls_json, tool_call_id, tool_name, route_used, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      msg.role,
      msg.content,
      JSON.stringify(msg.attachments ?? []),
      msg.thinking ?? '',
      JSON.stringify(msg.toolCalls ?? []),
      msg.toolCallId ?? null,
      msg.toolName ?? null,
      msg.routeUsed ?? null,
      now,
    )
    const id = Number(info.lastInsertRowid)
    if (msg.content.trim().length > 0) {
      this.db.prepare('INSERT INTO messages_fts (content, session_id, message_id) VALUES (?, ?, ?)').run(
        msg.content,
        sessionId,
        id,
      )
    }
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId)
    return {
      id,
      sessionId,
      role: msg.role,
      content: msg.content,
      ...(msg.attachments !== undefined && msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
      thinking: msg.thinking ?? '',
      toolCalls: msg.toolCalls ?? [],
      ...(msg.toolCallId === undefined ? {} : { toolCallId: msg.toolCallId }),
      ...(msg.toolName === undefined ? {} : { toolName: msg.toolName }),
      ...(msg.routeUsed === undefined ? {} : { routeUsed: msg.routeUsed }),
      createdAt: now,
    }
  }

  /** The newest messages of a conversation, oldest first. `beforeId` reaches further back. */
  listMessages(sessionId: string, limit: number = 200, beforeId: number = Number.MAX_SAFE_INTEGER): StoredMessageRecord[] {
    const clamped = Math.max(1, Math.min(1000, Math.floor(limit)))
    const rows = (this.db.prepare(
      'SELECT * FROM messages WHERE session_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
    ).all(sessionId, beforeId, clamped) as SqlRow[]).reverse()
    return rows.map((row) => {
      const toolCallId = typeof row.tool_call_id === 'string' ? row.tool_call_id : undefined
      const toolName = typeof row.tool_name === 'string' ? row.tool_name : undefined
      const routeUsed = typeof row.route_used === 'string' ? row.route_used : undefined
      const attachments = parseAttachments(asStr(row.attachments_json))
      return {
        id: asNum(row.id),
        sessionId: asStr(row.session_id),
        role: asStr(row.role) as LlmMessage['role'],
        content: asStr(row.content),
        ...(attachments.length > 0 ? { attachments } : {}),
        thinking: asStr(row.thinking),
        toolCalls: parseToolCalls(asStr(row.tool_calls_json)),
        ...(toolCallId === undefined ? {} : { toolCallId }),
        ...(toolName === undefined ? {} : { toolName }),
        ...(routeUsed === undefined ? {} : { routeUsed }),
        createdAt: asNum(row.created_at),
      }
    })
  }

  searchMessages(query: string, limit: number = 15): { sessionId: string; messageId: number; snippet: string }[] {
    const tokens = query.match(/[\p{L}\p{N}_]+/gu)
    if (!tokens || tokens.length === 0) return []
    const unique: string[] = []
    const seen = new Set<string>()
    for (const token of tokens) {
      const lower = token.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      unique.push(`"${token.replaceAll('"', '""')}"`)
      if (unique.length >= 16) break
    }
    const ftsQuery = unique.join(' OR ')
    const rows = this.db.prepare(`
      SELECT session_id, message_id, snippet(messages_fts, 0, '[', ']', '...', 18) AS snip
      FROM messages_fts
      WHERE messages_fts MATCH ?
      LIMIT ?
    `).all(ftsQuery, Math.max(1, Math.min(50, limit))) as SqlRow[]
    return rows.map(row => ({
      sessionId: asStr(row.session_id),
      messageId: asNum(row.message_id),
      snippet: asStr(row.snip),
    }))
  }

  scheduleTask(input: {
    readonly sessionId: string
    readonly prompt: string
    readonly intervalMs?: number
    readonly scheduleKind?: ScheduleKind
    readonly cronExpr?: string
    readonly timezone?: string
    readonly delayMs?: number
    /** For `once`, instead of `delayMs`. */
    readonly runAt?: number
    readonly now?: number
  }): ScheduledTaskRecord {
    const now = input.now ?? Date.now()
    const id = `tsk_${randomUUID().slice(0, 8)}`
    const scheduleKind: ScheduleKind = input.scheduleKind
      ?? (input.cronExpr ? 'cron' : 'interval')
    const timezone = input.timezone?.trim() || 'UTC'
    const intervalMs = Math.max(60_000, Math.floor(input.intervalMs ?? 3_600_000))
    let nextRunAt = now + intervalMs
    if (scheduleKind === 'cron') {
      if (!input.cronExpr) throw new Error('cronExpr is required when scheduleKind is "cron".')
      nextRunAt = computeNextCronRunMs(input.cronExpr, timezone, now)
    } else if (scheduleKind === 'once') {
      nextRunAt = input.runAt ?? now + Math.max(1_000, Math.floor(input.delayMs ?? intervalMs))
    }
    this.db.prepare(`
      INSERT INTO scheduled_tasks (id, session_id, prompt, schedule_kind, cron_expr, timezone, interval_ms, next_run_at, enabled, last_status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?)
    `).run(id, input.sessionId, input.prompt, scheduleKind, input.cronExpr ?? null, timezone, intervalMs, nextRunAt, now)
    return {
      id,
      sessionId: input.sessionId,
      prompt: input.prompt,
      scheduleKind,
      ...(input.cronExpr === undefined ? {} : { cronExpr: input.cronExpr }),
      timezone,
      intervalMs,
      nextRunAt,
      enabled: true,
      lastStatus: 'pending',
      createdAt: now,
    }
  }

  listScheduledTasks(): ScheduledTaskRecord[] {
    const rows = this.db.prepare('SELECT * FROM scheduled_tasks ORDER BY next_run_at ASC').all() as SqlRow[]
    return rows.map((row) => {
      const cronExpr = typeof row.cron_expr === 'string' && row.cron_expr.length > 0 ? row.cron_expr : undefined
      const rawKind = asStr(row.schedule_kind)
      const scheduleKind: ScheduleKind = rawKind === 'cron' || rawKind === 'once' ? rawKind : 'interval'
      return {
        id: asStr(row.id),
        sessionId: asStr(row.session_id),
        prompt: asStr(row.prompt),
        scheduleKind,
        ...(cronExpr === undefined ? {} : { cronExpr }),
        timezone: asStr(row.timezone) || 'UTC',
        intervalMs: asNum(row.interval_ms),
        nextRunAt: asNum(row.next_run_at),
        enabled: asNum(row.enabled) === 1,
        ...(typeof row.last_run_at === 'number' ? { lastRunAt: row.last_run_at } : {}),
        lastStatus: asStr(row.last_status),
        createdAt: asNum(row.created_at),
      }
    })
  }

  listDueTasks(now: number = Date.now()): ScheduledTaskRecord[] {
    return this.listScheduledTasks().filter(t => t.enabled && t.nextRunAt <= now)
  }

  markTaskRun(id: string, status: string, now: number = Date.now()): void {
    const row = this.db.prepare(
      'SELECT interval_ms, schedule_kind, cron_expr, timezone FROM scheduled_tasks WHERE id = ?',
    ).get(id) as SqlRow | undefined
    if (row === undefined) return
    const kind = asStr(row.schedule_kind)
    if (kind === 'once') {
      this.db.prepare(
        'UPDATE scheduled_tasks SET last_run_at = ?, last_status = ?, enabled = 0 WHERE id = ?',
      ).run(now, status.slice(0, 200), id)
      return
    }
    let nextRunAt = now + Math.max(60_000, asNum(row.interval_ms))
    if (kind === 'cron') {
      const expr = asStr(row.cron_expr)
      const tz = asStr(row.timezone) || 'UTC'
      if (expr.length > 0) {
        nextRunAt = computeNextCronRunMs(expr, tz, now)
      }
    }
    this.db.prepare(`
      UPDATE scheduled_tasks SET last_run_at = ?, last_status = ?, next_run_at = ? WHERE id = ?
    `).run(now, status.slice(0, 200), nextRunAt, id)
  }

  /** Try a task again at a later time. */
  retryTask(id: string, at: number, status: string): void {
    this.db.prepare('UPDATE scheduled_tasks SET next_run_at = ?, last_status = ? WHERE id = ?').run(at, status.slice(0, 200), id)
  }

  deleteScheduledTask(id: string): boolean {
    const info = this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id)
    return Number(info.changes) > 0
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
