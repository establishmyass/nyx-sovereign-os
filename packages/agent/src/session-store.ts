/**
 * Durable SQLite WAL + FTS5 session store, scheduled autonomous tasks,
 * and notes on long conversations for `@nyx-os/agent`.
 * @module @nyx-os/agent/session-store
 */

import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { helperOfChat, leaveNothing, openPrivateDatabase, protectSearch, workOf } from '@nyx-os/kernel'
import type { LlmAttachment, LlmMessage, LlmStreamRequest, LlmToolCall, ProviderParts } from '@nyx-os/llm'
import type { MemoryReference } from '@nyx-os/memory'
import type { ModelRoleId } from '@nyx-os/router'
import type { ChatAudience } from './audience.ts'
import { IN_A_CHAT, searchChats, withinWork, type ChatHit, type Reach } from './chat-search.ts'
import { ContextNotes, NOT_IN_A_NOTE, sourceKindsFromJson } from './context-notes.ts'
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

/** What came of other work for a chat in which she was in the middle of a step. It stands here until that step is over. */
export interface OpenNews {
  readonly id: number
  readonly sessionId: string
  readonly text: string
  readonly fromWork: string
  readonly helperId: string
  /** Where the shield's marks for it come from. */
  readonly marks: string
}

export interface StoredMessageRecord {
  readonly id: number
  readonly sessionId: string
  readonly role: LlmMessage['role']
  readonly content: string
  readonly attachments?: readonly LlmAttachment[]
  /** What came to her mind from her memory when the owner wrote this. */
  readonly context?: string
  readonly contextRefs?: readonly MemoryReference[]
  /** Inputs visible to the model that produced this reply. A transcript excerpt can repeat them. */
  readonly sourceKinds?: LlmStreamRequest['sourceKinds']
  readonly thinking: string
  readonly toolCalls: readonly LlmToolCall[]
  readonly toolCallId?: string
  readonly toolName?: string
  /** Recorded by the runtime. Tool text alone cannot identify a failure or denial. */
  readonly toolFailure?: 'failed' | 'blocked'
  readonly routeUsed?: string
  /** The lasting helper that wrote it. Without one it is Nyx. */
  readonly helperId?: string
  /** The goal or plan that it came from by itself, while nobody had asked in this chat. */
  readonly fromWork?: string
  readonly createdAt: number
  /** Only in what goes back to the model: see {@link AgentSessionStore.listMessagesAfter}. */
  readonly providerParts?: ProviderParts
}

/** `mail` runs when new mail comes, `hook` when somebody calls the plan's own address. */
export type ScheduleKind = 'interval' | 'cron' | 'once' | 'mail' | 'hook'

/** What a plan waits for when it isn't a time. */
export interface PlanTrigger {
  /** Only mail whose sender or subject holds one of these. Empty means all. */
  readonly from?: string
  readonly subject?: string
  /** How far each mail account was read. */
  readonly marks?: Readonly<Record<string, string>>
  /** The secret part of the address that starts a `hook`. */
  readonly secret?: string
}

export interface ScheduledTaskRecord {
  readonly id: string
  readonly sessionId: string
  /** A short name. Empty when the owner gave none. */
  readonly title: string
  readonly prompt: string
  readonly scheduleKind: ScheduleKind
  readonly trigger?: PlanTrigger
  /** All that she may use when it runs, because whoever planned it could use no more. */
  readonly cronExpr?: string
  readonly timezone: string
  readonly intervalMs: number
  readonly nextRunAt: number
  readonly enabled: boolean
  readonly lastRunAt?: number
  readonly lastStatus: string
  /** The helper that made it, who also does it. */
  readonly helperId?: string
  /** What whoever made it could use then. The plan gets no more than that. */
  readonly allowedTools?: readonly string[]
  readonly createdAt: number
}

const OWNERS_MESSAGES = `FROM messages JOIN sessions ON sessions.id = messages.session_id
  WHERE messages.role = 'user' AND audience = 'private' AND content NOT LIKE '[Scheduled Task%'
    AND session_id NOT GLOB 'app-with-*' AND ${IN_A_CHAT}`

/** Later than any clock that this program will see. */
export const NEVER = 8_640_000_000_000_000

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

function parseProviderParts(raw: string): { providerParts?: ProviderParts } {
  if (!raw) return {}
  try {
    return { providerParts: JSON.parse(raw) as ProviderParts }
  } catch {
    return {}
  }
}

/**
 * Repair tool-call/tool-result pairing after context compaction or mid-turn process restarts
 * so OpenAI/DeepSeek/Anthropic/Gemini never reject sessions with orphan `tool` turns.
 * Results stand in the order of their calls, whichever step was over first. Some models know them only by their place.
 */
export function repairToolTranscript(messages: readonly LlmMessage[]): LlmMessage[] {
  const out: LlmMessage[] = []
  let calls: readonly LlmToolCall[] = []
  let results = new Map<string, LlmMessage>()

  const flushPending = (): void => {
    for (const { id, name } of new Map(calls.map(call => [call.id, call])).values()) {
      out.push(results.get(id) ?? {
        role: 'tool',
        toolCallId: id,
        toolName: name,
        content: '[Tool execution interrupted before completion]',
      })
    }
    calls = []
    results = new Map()
  }

  for (const msg of messages) {
    if (msg.role === 'tool') {
      if (msg.toolCallId !== undefined && !results.has(msg.toolCallId) && calls.some(({ id }) => id === msg.toolCallId)) results.set(msg.toolCallId, msg)
      continue
    }
    flushPending()
    out.push(msg)
    if (msg.role === 'assistant') calls = msg.toolCalls ?? []
  }
  flushPending()
  return out
}

function toMessage(row: SqlRow): StoredMessageRecord {
  const attachments = parseAttachments(asStr(row.attachments_json))
  const sourceKinds = sourceKindsFromJson(asStr(row.source_kinds)) ?? ['document', 'tool'] as const
  return {
    id: asNum(row.id),
    sessionId: asStr(row.session_id),
    role: asStr(row.role) as LlmMessage['role'],
    content: asStr(row.content),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(sourceKinds.length ? { sourceKinds } : {}),
    // Before links, recalled words and other annotations were indistinguishable. Leave them on disk only.
    ...(row.context_refs == null ? {} : {
      ...(asStr(row.context) === '' ? {} : { context: asStr(row.context) }),
      contextRefs: JSON.parse(asStr(row.context_refs)) as MemoryReference[],
    }),
    thinking: asStr(row.thinking),
    toolCalls: parseToolCalls(asStr(row.tool_calls_json)),
    ...(typeof row.tool_call_id === 'string' ? { toolCallId: row.tool_call_id } : {}),
    ...(typeof row.tool_name === 'string' ? { toolName: row.tool_name } : {}),
    ...(row.tool_failure === 'failed' || row.tool_failure === 'blocked' ? { toolFailure: row.tool_failure } : {}),
    ...(typeof row.route_used === 'string' ? { routeUsed: row.route_used } : {}),
    ...(asStr(row.helper_id) === '' ? {} : { helperId: asStr(row.helper_id) }),
    ...(asStr(row.from_work) === '' ? {} : { fromWork: asStr(row.from_work) }),
    createdAt: asNum(row.created_at),
  }
}

export class AgentSessionStore {
  private readonly db: DatabaseSync
  /** Her notes on long conversations. */
  readonly notes: ContextNotes
  private closed = false

  constructor(dbPath: string = ':memory:') {
    this.db = openPrivateDatabase(dbPath)
    try {
      this.initializeSchema()
      this.notes = new ContextNotes(this.db)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private initializeSchema(): void {
    this.db.function('nyx_work_contains', { deterministic: true, directOnly: true },
      (root, id) => Number(withinWork(asStr(root), asStr(id))))
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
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

      CREATE TABLE IF NOT EXISTS conversation_notes (
        session_id TEXT PRIMARY KEY,
        up_to INTEGER NOT NULL,
        notes TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        session_id UNINDEXED,
        message_id UNINDEXED
      );

      CREATE TABLE IF NOT EXISTS open_news (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        text TEXT NOT NULL,
        from_work TEXT NOT NULL,
        helper_id TEXT NOT NULL,
        marks TEXT NOT NULL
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

      CREATE TABLE IF NOT EXISTS goal_schedule_receipts (
        session TEXT NOT NULL, call TEXT NOT NULL, task TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
        PRIMARY KEY(session,call)
      ) STRICT;
      -- Retain the call reservation after an edit, run or deletion. Even reverting an edit cannot
      -- turn a changed schedule back into authoritative evidence of the original plan.
      CREATE TRIGGER IF NOT EXISTS goal_schedule_updated AFTER UPDATE ON scheduled_tasks
      BEGIN UPDATE goal_schedule_receipts SET digest='' WHERE task=OLD.id; END;
      CREATE TRIGGER IF NOT EXISTS goal_schedule_removed AFTER DELETE ON scheduled_tasks
      BEGIN UPDATE goal_schedule_receipts SET digest='' WHERE task=OLD.id; END;
    `)
    this.ensureMigrations()
    protectSearch(this.db, 'messages_fts', () => {
      this.db.exec(`INSERT INTO messages_fts(content, session_id, message_id)
        SELECT content, session_id, id FROM messages WHERE trim(content) <> ''`)
    })
  }

  private ensureMigrations(): void {
    const msgCols = this.db.prepare('PRAGMA table_info(messages)').all() as { name?: string }[]
    if (!msgCols.some(c => c.name === 'attachments_json')) {
      this.db.exec("ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'")
    }
    // Only direct work for the primary bot may inform its automatic review. NULL includes
    // older messages (also writes during a rollback) whose bot cannot be established.
    if (!msgCols.some(c => c.name === 'owner_run_id')) this.db.exec('ALTER TABLE messages ADD COLUMN owner_run_id TEXT')
    this.db.exec('CREATE INDEX IF NOT EXISTS messages_owner_run ON messages(owner_run_id, session_id) WHERE owner_run_id IS NOT NULL')
    if (!msgCols.some(c => c.name === 'context_refs')) this.db.exec('ALTER TABLE messages ADD COLUMN context_refs TEXT')
    if (!msgCols.some(c => c.name === 'context')) {
      this.db.exec("ALTER TABLE messages ADD COLUMN context TEXT NOT NULL DEFAULT ''")
    }
    for (const column of ['provider_parts', 'helper_id', 'from_work', 'tool_failure']) {
      if (!msgCols.some(c => c.name === column)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`)
    }
    // An older server may write into this database again after a rollback. Its
    // INSERT omits the provenance column. An explicit [] means known clean input.
    if (!msgCols.some(c => c.name === 'source_kinds')) this.db.exec('ALTER TABLE messages ADD COLUMN source_kinds TEXT')
    this.db.exec('CREATE INDEX IF NOT EXISTS unlabelled_messages ON messages(session_id) WHERE source_kinds IS NULL')
    if (this.db.prepare('SELECT 1 FROM messages WHERE source_kinds IS NULL LIMIT 1').get()) this.inTransaction(() => {
      // Only recompute legacy rows. Preserve actual provenance recorded by newer
      // servers even if an unrelated earlier attachment was subsequently deleted.
      this.db.exec(`
        WITH affected AS (SELECT DISTINCT session_id FROM messages WHERE source_kinds IS NULL),
        first_input AS (
          SELECT m.session_id,
            MIN(CASE WHEN attachments_json NOT IN ('', '[]') OR instr(content, '[Attached Document: ') > 0
              OR instr(context, '[Attached Document: ') > 0 THEN id END) AS first_file,
            MIN(CASE WHEN role='tool' THEN id END) AS first_tool
          FROM affected JOIN messages m ON m.session_id=affected.session_id GROUP BY m.session_id
        )
        UPDATE messages AS reply SET source_kinds = CASE
          WHEN reply.role<>'assistant' OR reply.from_work<>'' THEN '[]'
          WHEN reply.id > first_file AND reply.id > first_tool THEN '["document","tool"]'
          WHEN reply.id > first_file THEN '["document"]'
          WHEN reply.id > first_tool THEN '["tool"]'
          ELSE '[]' END
        FROM first_input WHERE reply.session_id=first_input.session_id AND reply.source_kinds IS NULL
      `)
    })
    const sessionCols = this.db.prepare('PRAGMA table_info(sessions)').all() as { name?: string }[]
    if (!sessionCols.some(c => c.name === 'audience')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN audience TEXT NOT NULL DEFAULT 'private'")
    }
    // Chats from when a model could run on the owner's computer. They go on with the usual one.
    this.db.exec("UPDATE sessions SET role = 'companion' WHERE role = 'private-local'; UPDATE sessions SET route_override = NULL WHERE route_override LIKE 'pc-gpu/%'")
    const taskCols = this.db.prepare('PRAGMA table_info(scheduled_tasks)').all() as { name?: string }[]
    const taskNames = new Set(taskCols.map(c => c.name ?? ''))
    if (!taskNames.has('schedule_kind')) {
      this.db.exec("ALTER TABLE scheduled_tasks ADD COLUMN schedule_kind TEXT NOT NULL DEFAULT 'interval'")
    }
    if (!taskNames.has('cron_expr')) {
      this.db.exec('ALTER TABLE scheduled_tasks ADD COLUMN cron_expr TEXT')
    }
    if (!taskNames.has('title')) {
      this.db.exec("ALTER TABLE scheduled_tasks ADD COLUMN title TEXT NOT NULL DEFAULT ''")
    }
    if (!taskNames.has('trigger_json')) {
      this.db.exec("ALTER TABLE scheduled_tasks ADD COLUMN trigger_json TEXT NOT NULL DEFAULT ''")
    }
    for (const column of ['helper_id', 'allowed_tools_json']) {
      if (!taskNames.has(column)) this.db.exec(`ALTER TABLE scheduled_tasks ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`)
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

  /** Only the owner's visible conversation headings. An ID lookup never bypasses the audience check. */
  *ownerChats(options: { ids?: readonly string[], limit?: number } = {}): IterableIterator<Pick<SessionRecord, 'id' | 'title' | 'updatedAt'>> {
    const { ids, limit } = options
    if (ids?.length === 0) return
    const rows = this.db.prepare(`
      SELECT session_id, title, updated_at FROM (
        SELECT id AS session_id, title, updated_at FROM sessions WHERE audience = 'private'
      ) WHERE ${IN_A_CHAT} AND session_id NOT GLOB 'a2a:*' AND session_id NOT GLOB 'room:*'
        ${ids ? 'AND session_id IN (SELECT value FROM json_each(?))' : ''}
      ORDER BY updated_at DESC, session_id DESC LIMIT ?
    `).iterate(...(ids ? [JSON.stringify(ids)] : []), limit ?? -1)
    for (const row of rows) yield { id: asStr(row.session_id), title: asStr(row.title), updatedAt: asNum(row.updated_at) }
  }

  private inTransaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = work()
      this.db.exec('COMMIT')
      return out
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    }
  }

  deleteSession(id: string): boolean {
    const deleted = this.inTransaction(() => {
      const info = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
      this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id)
      this.db.prepare('DELETE FROM messages_fts WHERE session_id = ?').run(id)
      this.db.prepare('DELETE FROM open_news WHERE session_id = ?').run(id)
      this.notes.forget(id)
      return Number(info.changes) > 0
    })
    if (deleted) leaveNothing(this.db)
    return deleted
  }

  renameSession(id: string, title: string): boolean {
    return Number(this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, id).changes) > 0
  }

  /**
   * Take the owner's last message and everything after it out of a conversation, so that a new one can stand there.
   * Returns what it took, or undefined when that message isn't the last one that the owner wrote. What came of a goal
   * or a plan meanwhile was no answer to it, and stays.
   */
  takeBackFrom(sessionId: string, messageId: number): StoredMessageRecord[] | undefined {
    const removed = this.inTransaction(() => {
      const [first, ...others] = this.listMessagesAfter(sessionId, messageId - 1)
      if (first?.id !== messageId || first.role !== 'user' || others.some(message => message.role === 'user')) return undefined
      if (!this.notes.takeBackFrom(sessionId, messageId)) return undefined
      this.db.prepare("DELETE FROM messages_fts WHERE session_id = ? AND message_id >= ? AND message_id NOT IN (SELECT id FROM messages WHERE session_id = ? AND from_work <> '')").run(sessionId, messageId, sessionId)
      this.db.prepare("DELETE FROM messages WHERE session_id = ? AND id >= ? AND from_work = ''").run(sessionId, messageId)
      return [first, ...others.filter(message => message.fromWork === undefined)]
    })
    if (removed !== undefined) leaveNothing(this.db)
    return removed
  }
  appendMessage(sessionId: string, msg: LlmMessage & Pick<StoredMessageRecord, 'routeUsed' | 'context' | 'contextRefs' | 'sourceKinds' | 'helperId' | 'fromWork' | 'toolFailure'>, ownerRunId?: string): StoredMessageRecord {
    const now = Date.now()
    const id = this.inTransaction(() => {
      const info = this.db.prepare(`
        INSERT INTO messages (session_id, role, content, attachments_json, thinking, tool_calls_json, tool_call_id, tool_name, route_used, context, context_refs, source_kinds, provider_parts, helper_id, from_work, tool_failure, created_at, owner_run_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        msg.context ?? '',
        JSON.stringify(msg.contextRefs ?? []),
        JSON.stringify(msg.sourceKinds ?? []),
        msg.providerParts === undefined ? '' : JSON.stringify(msg.providerParts),
        msg.helperId ?? '',
        msg.fromWork ?? '',
        msg.toolFailure ?? '',
        now, ownerRunId || null,
      )
      // A new turn begins. What the provider sealed was only for the one before.
      if (msg.role === 'user') this.db.prepare("UPDATE messages SET provider_parts = '' WHERE session_id = ? AND provider_parts <> ''").run(sessionId)
      const insertedId = Number(info.lastInsertRowid)
      if (msg.content.trim().length > 0) {
        this.db.prepare('INSERT INTO messages_fts (content, session_id, message_id) VALUES (?, ?, ?)').run(
          msg.content,
          sessionId,
          insertedId,
        )
      }
      this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId)
      return insertedId
    })
    return {
      id,
      sessionId,
      role: msg.role,
      content: msg.content,
      ...(msg.attachments !== undefined && msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
      ...(msg.context ? { context: msg.context } : {}),
      contextRefs: msg.contextRefs ?? [],
      ...(msg.sourceKinds?.length ? { sourceKinds: msg.sourceKinds } : {}),
      thinking: msg.thinking ?? '',
      toolCalls: msg.toolCalls ?? [],
      ...(msg.toolCallId === undefined ? {} : { toolCallId: msg.toolCallId }),
      ...(msg.toolName === undefined ? {} : { toolName: msg.toolName }),
      ...(msg.toolFailure ? { toolFailure: msg.toolFailure } : {}),
      ...(msg.routeUsed === undefined ? {} : { routeUsed: msg.routeUsed }),
      ...(msg.helperId ? { helperId: msg.helperId } : {}),
      ...(msg.fromWork ? { fromWork: msg.fromWork } : {}),
      createdAt: now,
    }
  }

  keepNews({ sessionId, text, fromWork, helperId, marks }: Omit<OpenNews, 'id'>): OpenNews {
    const { lastInsertRowid } = this.db.prepare('INSERT INTO open_news (session_id, text, from_work, helper_id, marks) VALUES (?, ?, ?, ?, ?)').run(sessionId, text, fromWork, helperId, marks)
    return { id: Number(lastInsertRowid), sessionId, text, fromWork, helperId, marks }
  }

  dropNews(id: number): void { this.db.prepare('DELETE FROM open_news WHERE id = ?').run(id) }

  /** What a restart left, the oldest first. */
  listOpenNews(): OpenNews[] {
    return this.db.prepare('SELECT id, session_id AS sessionId, text, from_work AS fromWork, helper_id AS helperId, marks FROM open_news ORDER BY id').all() as unknown as OpenNews[]
  }

  /** The question before this answer, however many steps it took to answer it. */
  correctionTarget(sessionId: string, answerId?: number): { question: string, helper: string, newest: boolean } | undefined {
    const answer = this.db.prepare("SELECT id, helper_id FROM messages WHERE session_id = ? AND role = 'assistant' AND from_work = '' AND (? IS NULL OR id = ?) ORDER BY id DESC LIMIT 1")
      .get(sessionId, answerId ?? null, answerId ?? null)
    if (answer === undefined) return undefined
    const id = asNum(answer.id)
    const asked = this.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'user' AND from_work = '' AND id < ? ORDER BY id DESC LIMIT 1").get(sessionId, id)
    const newest = this.db.prepare("SELECT 1 FROM messages WHERE session_id = ? AND role = 'user' AND id > ? LIMIT 1").get(sessionId, id) === undefined
    return { question: asStr(asked?.content), helper: asStr(answer.helper_id), newest }
  }

  /** The newest messages of a conversation, oldest first. `beforeId` reaches further back. */
  /** Bounded, receipt-only restoration. Do not count pending tool calls or
   * stream placeholders as completed steps on restart. */
  recentResults(session: string, run: string): {tool:string, outcome:string}[] {
    return this.db.prepare(`SELECT tool_name,tool_failure FROM messages
      WHERE owner_run_id=? AND session_id=? AND role='tool' AND content NOT LIKE '[Not done yet]%'
      ORDER BY id DESC LIMIT 36`).all(run,session).reverse().map(r=>({
        tool:String(r.tool_name), outcome:r.tool_failure ? String(r.tool_failure) : 'returned',
      }))
  }

  listMessages(sessionId: string, limit: number = 200, beforeId: number = Number.MAX_SAFE_INTEGER): StoredMessageRecord[] {
    const clamped = Math.max(1, Math.min(1000, Math.floor(limit)))
    return (this.db.prepare(
      'SELECT * FROM messages WHERE session_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
    ).all(sessionId, beforeId, clamped) as SqlRow[]).reverse().map(toMessage)
  }

  /** Everything after a message, oldest first, with what the provider wants back. That is for the model alone, so {@link listMessages} leaves it out. */
  listMessagesAfter(sessionId: string, afterId: number): StoredMessageRecord[] {
    return (this.db.prepare('SELECT * FROM messages WHERE session_id = ? AND id > ? ORDER BY id ASC').all(sessionId, afterId) as SqlRow[]).map(row => ({ ...toMessage(row), ...parseProviderParts(asStr(row.provider_parts)) }))
  }

  /** The messages that she still reads word for word: all but the ones that a note stands for. */
  listStanding(sessionId: string): StoredMessageRecord[] {
    const first = this.db.prepare(`SELECT MIN(id) AS id FROM messages WHERE session_id = ? AND ${NOT_IN_A_NOTE}`).get(sessionId) as { id: number | null }
    if (first.id === null) return []
    const notes = this.notes.list(sessionId)
    return this.listMessagesAfter(sessionId, first.id - 1).filter(({ id }) => !notes.some(({ from, upTo }) => from <= id && id <= upTo))
  }

  /** What the owner wrote to her in their own chats, oldest first. Plans, projects, helpers and rooms are left out. */
  listOwnerMessages({ after = 0, before = Number.MAX_SAFE_INTEGER, limit = 60 }: { readonly after?: number, readonly before?: number, readonly limit?: number } = {}): { id: number, sessionId: string, text: string, at: number }[] {
    const rows = this.db.prepare(`
      SELECT messages.id AS id, session_id AS sessionId, content AS text, messages.created_at AS at ${OWNERS_MESSAGES}
        AND owner_run_id IS NOT NULL AND route_override IS NULL AND messages.id > ? AND messages.id < ? ORDER BY messages.id DESC LIMIT ?
    `).all(after, before, limit) as unknown as { id: number, sessionId: string, text: string, at: number }[]
    return rows.reverse()
  }

  /** Approvals must still point to an owner's message. Edits and deletion revoke that evidence. */
  hasOwnerRun(sessionId: string, runId: string): boolean {
    return !!runId && !!this.db.prepare(`SELECT 1 ${OWNERS_MESSAGES}
      AND session_id = ? AND owner_run_id = ? AND route_override IS NULL LIMIT 1`).get(sessionId, runId)
  }

  /** Same-chat timestamps overlap for @mentions, scheduled turns and background work. */
  ownerSteps(sessionId: string, runId: string): StoredMessageRecord[] {
    if (!this.hasOwnerRun(sessionId, runId)) return []
    return (this.db.prepare(`SELECT * FROM messages WHERE session_id = ? AND owner_run_id = ? AND role = 'assistant'
      AND helper_id = '' AND tool_calls_json <> '[]' ORDER BY id LIMIT 200`).all(sessionId, runId) as SqlRow[]).map(toMessage)
  }

  /** Since when the owner writes to her, and on how many days they did. */
  timeTogether(): { since: number, days: number, messages: number } | undefined {
    const row = this.db.prepare(`SELECT MIN(messages.created_at) AS since, COUNT(DISTINCT messages.created_at / 86400000) AS days, COUNT(*) AS messages ${OWNERS_MESSAGES}`).get() as { since: number | null, days: number, messages: number }
    return row.since === null ? undefined : { ...row, since: row.since }
  }

  getMessage(id: number): StoredMessageRecord | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as SqlRow | undefined
    return row === undefined ? undefined : toMessage(row)
  }

  /** The numbers before and after a message in its conversation. */
  neighboursOf({ id, sessionId }: StoredMessageRecord): { readonly before?: number, readonly after?: number } {
    const { before, after } = this.db.prepare('SELECT (SELECT MAX(id) FROM messages WHERE session_id = ?1 AND id < ?2) AS before, (SELECT MIN(id) FROM messages WHERE session_id = ?1 AND id > ?2) AS after').get(sessionId, id) as { before: number | null, after: number | null }
    return { ...(before === null ? {} : { before }), ...(after === null ? {} : { after }) }
  }

  /** What may be looked at from a conversation. `onlyOwn` where she may use only some tools: her own work, and nothing of the owner's chats. */
  reachOf(sessionId: string, onlyOwn: boolean, helperId = helperOfChat(sessionId)): Reach {
    const { asked } = this.db.prepare("SELECT coalesce(MAX(id), 0) AS asked FROM messages WHERE session_id = ? AND role = 'user'").get(sessionId) as { asked: number }
    if (helperId !== undefined) {
      // A bot addressed by @ in the owner's chat or through a handoff cannot reopen the parent transcript.
      // Match full IDs even for legacy bots whose names contained the "--" delimiter.
      const exact: string[] = []
      const own = (id: string): boolean => id.startsWith('app-with-') && !id.includes(':') && helperOfChat(id) === helperId
      if (onlyOwn) {
        if (own(sessionId)) exact.push(sessionId)
      } else {
        const rows = this.db.prepare("SELECT id FROM sessions WHERE audience = 'private' AND id GLOB ?").iterate(`app-with-${helperId}--*`)
        for (const row of rows) if (own(asStr(row.id))) exact.push(asStr(row.id))
      }
      if (sessionId.includes(':sub:') || /^(?:tm|goal|job):/.test(sessionId)) exact.push(sessionId)
      return { asked, chats: false, work: exact.includes(sessionId) ? [sessionId] : [], exact }
    }
    // Whoever works for a chat with few tools doesn't get to read that chat.
    const root = onlyOwn && sessionId.includes(':sub:') ? sessionId : workOf(sessionId)
    // A goal and a plan work in conversations of their own. Their ids stand in what came back when she made them. A list
    // names all plans of the owner, and those aren't of this work.
    // A named handoff returns an answer to this chat, never a grant on the recipient's
    // own goal or plan. Exclude its nested tool results as well as @mention turns.
    const made = this.db.prepare(`SELECT content FROM messages WHERE helper_id = ''
      AND tool_name IN ('goal_start', 'schedule_manage', 'subagent_delegate')
      AND nyx_work_contains(?, session_id)`).all(root) as { content: string }[]
    const ids = new Set(made.flatMap(({ content }) => /^\{(?:"started":true,)?"id":"(goal_[\da-f-]{36}|tsk_[\da-f]{8})"/.exec(content)?.[1] ?? []))
    // One that she made while she worked alone has a chat of its own.
    const ownChat = this.db.prepare("SELECT session_id FROM scheduled_tasks WHERE id = ? AND helper_id = '' AND session_id LIKE 'job:%'")
    const chatsOf = (id: string): string[] => [`job:${id}`, `event:${id}`, ...(ownChat.all(id) as { session_id: string }[]).map(plan => plan.session_id)]
    return { asked, chats: !onlyOwn, work: [root, ...[...ids].slice(-40).flatMap(id => id.startsWith('goal_') ? [`goal:${id}`] : chatsOf(id))] }
  }

  searchMessages(query: string, limit: number = 15, reach: Reach = { chats: true, work: [], owner: true }): ChatHit[] {
    return searchChats(this.db, query, limit, reach)
  }

  /** Bind the actual assistant row and call offset, never the model's reusable call id. */
  private scheduleDigest(session: string, call: string, helper: string, args: Record<string, unknown>, task: string): string | undefined {
    const ids = /^([1-9]\d*):(0|[1-9]\d*)$/.exec(call)
    if (!ids || !/^goal:[^:]+:turn:[1-9]\d*$/.test(session) || args.op !== 'create') return
    const message = this.getMessage(Number(ids[1]))
    if (!message || message.sessionId !== session || message.role !== 'assistant' || (message.helperId ?? '') !== helper) return
    const original = message.toolCalls[Number(ids[2])]
    if (original?.name !== 'schedule_manage' || original.argumentsError !== undefined ||
        JSON.stringify(original.arguments) !== JSON.stringify(args)) return
    const plan = this.db.prepare('SELECT * FROM scheduled_tasks WHERE id=? AND helper_id=?').get(task, helper)
    if (!plan) return
    return createHash('sha256').update(JSON.stringify([session, call, helper, original.name, args, plan])).digest('hex')
  }

  /** An interrupted CREATE must leave both the plan and its evidence, or neither. */
  scheduleForGoal(input: Parameters<AgentSessionStore['scheduleTask']>[0], session: string, call: string, args: Record<string, unknown>): ScheduledTaskRecord {
    return this.inTransaction(() => {
      const saved = this.scheduleTask(input)
      const digest = this.scheduleDigest(session, call, input.helperId ?? '', args, saved.id)
      if (!digest) throw new Error('Cannot bind the plan to its original goal step.')
      this.db.prepare('INSERT INTO goal_schedule_receipts(session,call,task,digest) VALUES (?,?,?,?)').run(session, call, saved.id, digest)
      return saved
    })
  }

  confirmsSchedule(session: string, call: string, helper: string, input: string): boolean {
    try {
      return this.inTransaction(() => {
        const receipt = this.db.prepare("SELECT task,digest FROM goal_schedule_receipts WHERE session=? AND call=? AND digest<>''").get(session, call)
        return !!receipt && receipt.digest === this.scheduleDigest(session, call, helper, JSON.parse(input) as Record<string, unknown>, String(receipt.task))
      })
    } catch { return false }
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
    readonly title?: string
    readonly trigger?: PlanTrigger
    readonly helperId?: string
    readonly allowedTools?: readonly string[]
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
    // Mail is looked for at once, so that only what comes from now on counts. An address waits until it is called.
    if (scheduleKind === 'mail') nextRunAt = now
    if (scheduleKind === 'hook') nextRunAt = NEVER
    const title = input.title?.trim().slice(0, 100) ?? ''
    this.db.prepare(`
      INSERT INTO scheduled_tasks (id, session_id, title, prompt, schedule_kind, cron_expr, trigger_json, timezone, interval_ms, next_run_at, enabled, last_status, helper_id, allowed_tools_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?, ?, ?)
    `).run(id, input.sessionId, title, input.prompt, scheduleKind, input.cronExpr ?? null, input.trigger === undefined ? '' : JSON.stringify(input.trigger), timezone, intervalMs, nextRunAt, input.helperId ?? '', input.allowedTools === undefined ? '' : JSON.stringify(input.allowedTools), now)
    return {
      id,
      sessionId: input.sessionId,
      title,
      ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
      prompt: input.prompt,
      scheduleKind,
      ...(input.cronExpr === undefined ? {} : { cronExpr: input.cronExpr }),
      timezone,
      intervalMs,
      nextRunAt,
      enabled: true,
      lastStatus: 'pending',
      ...(input.helperId === undefined ? {} : { helperId: input.helperId }),
      ...(input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools }),
      createdAt: now,
    }
  }

  listScheduledTasks(): ScheduledTaskRecord[] {
    const rows = this.db.prepare('SELECT * FROM scheduled_tasks ORDER BY next_run_at ASC').all() as SqlRow[]
    return rows.map((row) => {
      const cronExpr = typeof row.cron_expr === 'string' && row.cron_expr.length > 0 ? row.cron_expr : undefined
      const rawKind = asStr(row.schedule_kind)
      const scheduleKind: ScheduleKind = rawKind === 'cron' || rawKind === 'once' || rawKind === 'mail' || rawKind === 'hook' ? rawKind : 'interval'
      const trigger = asStr(row.trigger_json)
      return {
        id: asStr(row.id),
        sessionId: asStr(row.session_id),
        title: asStr(row.title),
        prompt: asStr(row.prompt),
        scheduleKind,
        ...(trigger === '' ? {} : { trigger: JSON.parse(trigger) as PlanTrigger }),
        ...(cronExpr === undefined ? {} : { cronExpr }),
        timezone: asStr(row.timezone) || 'UTC',
        intervalMs: asNum(row.interval_ms),
        nextRunAt: asNum(row.next_run_at),
        enabled: asNum(row.enabled) === 1,
        ...(typeof row.last_run_at === 'number' ? { lastRunAt: row.last_run_at } : {}),
        lastStatus: asStr(row.last_status),
        ...(asStr(row.helper_id) === '' ? {} : { helperId: asStr(row.helper_id) }),
        ...(asStr(row.allowed_tools_json) === '' ? {} : { allowedTools: JSON.parse(asStr(row.allowed_tools_json)) as string[] }),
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
    let nextRunAt = kind === 'hook' ? NEVER : now + Math.max(60_000, asNum(row.interval_ms))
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

  /** Change a plan. A new time counts from now on. */
  updateTask(id: string, input: Parameters<AgentSessionStore['scheduleTask']>[0]): ScheduledTaskRecord | undefined {
    const old = this.listScheduledTasks().find(task => task.id === id)
    if (old === undefined) return undefined
    // Changing the time or prompt never grants more tools, even when edited from a less restricted chat.
    const next = this.scheduleTask({
      ...input, sessionId: old.sessionId,
      ...(old.helperId === undefined ? {} : { helperId: old.helperId }),
      ...(old.allowedTools === undefined ? {} : { allowedTools: old.allowedTools.filter(tool => input.allowedTools?.includes(tool) !== false) }),
    })
    this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id)
    this.db.prepare('UPDATE scheduled_tasks SET id = ?, enabled = ?, last_run_at = ?, last_status = ?, created_at = ? WHERE id = ?')
      .run(id, old.enabled || old.scheduleKind === 'once' ? 1 : 0, old.lastRunAt ?? null, old.lastStatus, old.createdAt, next.id)
    return this.listScheduledTasks().find(task => task.id === id)
  }

  /** A plan that goes on again doesn't make up for what it missed. */
  setTaskEnabled(id: string, enabled: boolean, now: number = Date.now()): boolean {
    const task = this.listScheduledTasks().find(item => item.id === id)
    if (task === undefined) return false
    const nextRunAt = !enabled ? task.nextRunAt
      : task.scheduleKind === 'cron' ? computeNextCronRunMs(task.cronExpr ?? '', task.timezone, now)
        : task.scheduleKind === 'interval' ? now + task.intervalMs : task.scheduleKind === 'mail' ? now : task.nextRunAt
    // Mail that came during the break is old by now.
    const trigger = task.trigger === undefined ? '' : JSON.stringify(enabled ? { ...task.trigger, marks: {} } : task.trigger)
    this.db.prepare('UPDATE scheduled_tasks SET enabled = ?, next_run_at = ?, trigger_json = ? WHERE id = ?').run(enabled ? 1 : 0, nextRunAt, trigger, id)
    return true
  }

  setTaskTrigger(id: string, trigger: PlanTrigger): void {
    this.db.prepare('UPDATE scheduled_tasks SET trigger_json = ? WHERE id = ?').run(JSON.stringify(trigger), id)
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
