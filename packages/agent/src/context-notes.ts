/**
 * Where her notes on conversations are kept. A note stands in the place of the messages from one number to another. The
 * messages themselves stay as they are.
 * @module @nyx-os/agent/context-notes
 */

import type { DatabaseSync } from 'node:sqlite'
import type { LlmStreamRequest } from '@nyx-os/llm'
import type { MemoryReference } from '@nyx-os/memory'

/** A part of a conversation, by the numbers of its first and its last message. */
export type Part = readonly [from: number, upTo: number]

export interface ContextNote {
  readonly from: number
  readonly upTo: number
  /** One, or several when older notes were folded together into this one. */
  readonly parts: readonly Part[]
  readonly text: string
  /** An absent list means the old format, whose sources cannot be checked. */
  readonly contextRefs?: readonly MemoryReference[]
  /** A summary can quote content even after every heading and tool marker has gone. */
  readonly sourceKinds?: LlmStreamRequest['sourceKinds']
}

export interface PrunedMessage {
  readonly id: number
  readonly summary: string
  /** An absent list means provenance cannot be checked. */
  readonly contextRefs?: readonly MemoryReference[]
  readonly sourceKinds?: LlmStreamRequest['sourceKinds']
}

interface NoteRow { readonly from_id: number, readonly up_to: number, readonly parts_json: string, readonly text: string, readonly context_refs: string | null, readonly source_kinds: string | null }
interface PrunedRow { readonly message_id: number, readonly summary: string, readonly context_refs: string | null, readonly source_kinds: string | null }

export function sourceKindsFromJson(encoded: string | null): ContextNote['sourceKinds'] {
  if (encoded === null) return undefined
  try {
    const kinds: unknown = JSON.parse(encoded)
    if (Array.isArray(kinds) && kinds.every(kind => ['tool', 'audio', 'image', 'document'].includes(kind))) return kinds
  } catch { /* Reread the original messages when provenance is unavailable. */ }
  return undefined
}

/** Every message but the ones that a note stands for. */
export const NOT_IN_A_NOTE = 'NOT EXISTS (SELECT 1 FROM context_notes n WHERE n.session_id = messages.session_id AND messages.id BETWEEN n.from_id AND n.up_to)'

export class ContextNotes {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS context_notes (
        session_id TEXT NOT NULL,
        from_id INTEGER NOT NULL,
        up_to INTEGER NOT NULL,
        parts_json TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, from_id)
      );
      CREATE TABLE IF NOT EXISTS context_short (
        session_id TEXT PRIMARY KEY,
        up_to INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS context_told (
        session_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        percent INTEGER NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (session_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS context_pruned (
        session_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        summary TEXT NOT NULL,
        context_refs TEXT,
        source_kinds TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, message_id)
      );
    `)
    const columns = new Set(db.prepare('PRAGMA table_info(context_notes)').all().map(col => col.name))
    if (!columns.has('context_refs')) db.exec('ALTER TABLE context_notes ADD COLUMN context_refs TEXT')
    if (!columns.has('source_kinds')) db.exec('ALTER TABLE context_notes ADD COLUMN source_kinds TEXT')
    this.takeOver()
  }

  /** Before, a conversation had one note on everything up to a message. It goes on as the first of several, and stays where it was for an older version. */
  private takeOver(): void {
    this.db.exec(`
      INSERT INTO context_notes (session_id, from_id, up_to, parts_json, text, created_at)
      SELECT old.session_id, MIN(messages.id), old.up_to, json_array(json_array(MIN(messages.id), old.up_to)), old.notes, old.updated_at
      FROM conversation_notes old JOIN messages ON messages.session_id = old.session_id AND messages.id <= old.up_to
      WHERE NOT EXISTS (SELECT 1 FROM context_notes n WHERE n.session_id = old.session_id)
      GROUP BY old.session_id
    `)
  }

  /** A folded conversation continues to need its context tools. Do not load the notes just to check. */
  hasNotes(sessionId: string): boolean {
    return this.db.prepare('SELECT 1 FROM context_notes WHERE session_id = ? LIMIT 1').get(sessionId) !== undefined
  }

  /** In the order in which they stand in the conversation. */
  list(sessionId: string): ContextNote[] {
    return (this.db.prepare('SELECT from_id, up_to, parts_json, text, context_refs, source_kinds FROM context_notes WHERE session_id = ? ORDER BY from_id').all(sessionId) as unknown as NoteRow[])
      .map(row => {
        const sourceKinds = sourceKindsFromJson(row.source_kinds)
        return {
          from: row.from_id, upTo: row.up_to, parts: JSON.parse(row.parts_json) as Part[], text: row.text,
          ...(sourceKinds === undefined ? {} : { sourceKinds }),
          ...(row.context_refs === null ? {} : { contextRefs: JSON.parse(row.context_refs) as MemoryReference[] }),
        }
      })
  }

  /** Write a note down. It takes the place of the ones that lie within it. */
  put(sessionId: string, { from, upTo, parts, text, contextRefs = [], sourceKinds }: ContextNote): void {
    this.db.exec('SAVEPOINT put_note')
    try {
      this.db.prepare('DELETE FROM context_notes WHERE session_id = ? AND from_id >= ? AND up_to <= ?').run(sessionId, from, upTo)
      this.db.prepare('DELETE FROM context_told WHERE session_id = ?').run(sessionId)
      this.db.prepare('INSERT INTO context_notes (session_id, from_id, up_to, parts_json, text, created_at, context_refs, source_kinds) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(sessionId, from, upTo, JSON.stringify(parts), text, Date.now(), JSON.stringify(contextRefs), sourceKinds === undefined ? null : JSON.stringify(sourceKinds))
    } catch (error) {
      this.db.exec('ROLLBACK TO put_note')
      throw error
    } finally {
      this.db.exec('RELEASE put_note')
    }
  }

  /** Selectively shortened tool outputs, keyed by message number. Original rows stay archived in messages. */
  pruned(sessionId: string): Map<number, PrunedMessage> {
    const rows = this.db.prepare('SELECT message_id, summary, context_refs, source_kinds FROM context_pruned WHERE session_id = ? ORDER BY message_id').all(sessionId) as unknown as PrunedRow[]
    return new Map(rows.map(row => {
      const sourceKinds = sourceKindsFromJson(row.source_kinds)
      return [row.message_id, {
        id: row.message_id,
        summary: row.summary,
        ...(sourceKinds === undefined ? {} : { sourceKinds }),
        ...(row.context_refs === null ? {} : { contextRefs: JSON.parse(row.context_refs) as MemoryReference[] }),
      }]
    }))
  }

  /** Replace specific older tool outputs in standing view while preserving their tool-result structure and provenance. */
  prune(sessionId: string, entries: readonly PrunedMessage[]): void {
    if (entries.length === 0) return
    this.db.exec('SAVEPOINT prune_messages')
    try {
      this.db.prepare('DELETE FROM context_told WHERE session_id = ?').run(sessionId)
      const upsert = this.db.prepare(`
        INSERT INTO context_pruned (session_id, message_id, summary, context_refs, source_kinds, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, message_id) DO UPDATE SET
          summary = excluded.summary,
          context_refs = excluded.context_refs,
          source_kinds = excluded.source_kinds,
          created_at = excluded.created_at
      `)
      const now = Date.now()
      for (const { id, summary, contextRefs = [], sourceKinds } of entries) {
        upsert.run(sessionId, id, summary, JSON.stringify(contextRefs), sourceKinds === undefined ? null : JSON.stringify(sourceKinds), now)
      }
    } catch (error) {
      this.db.exec('ROLLBACK TO prune_messages')
      throw error
    } finally {
      this.db.exec('RELEASE prune_messages')
    }
  }

  /** The messages from this one on go away, and with them the notes on them. False when a note reaches into them from before. */
  takeBackFrom(sessionId: string, messageId: number): boolean {
    if (this.db.prepare('SELECT 1 FROM context_notes WHERE session_id = ? AND from_id < ? AND up_to >= ?').get(sessionId, messageId, messageId) !== undefined) return false
    this.db.prepare('DELETE FROM context_notes WHERE session_id = ? AND from_id >= ?').run(sessionId, messageId)
    this.db.prepare('DELETE FROM context_told WHERE session_id = ? AND message_id >= ?').run(sessionId, messageId)
    this.db.prepare('DELETE FROM context_pruned WHERE session_id = ? AND message_id >= ?').run(sessionId, messageId)
    return true
  }

  forget(sessionId: string): void {
    for (const table of ['context_notes', 'context_short', 'context_told', 'context_pruned', 'conversation_notes']) this.db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId)
  }

  /** Up to this message, long results and arguments are read in short. It is remembered, so that they look the same with every step. */
  shortUpTo(sessionId: string): number {
    return (this.db.prepare('SELECT up_to FROM context_short WHERE session_id = ?').get(sessionId) as { up_to: number } | undefined)?.up_to ?? 0
  }

  setShortUpTo(sessionId: string, upTo: number): void {
    if (upTo <= this.shortUpTo(sessionId)) return
    this.db.prepare('DELETE FROM context_told WHERE session_id = ?').run(sessionId)
    this.db.prepare('INSERT INTO context_short (session_id, up_to) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET up_to = excluded.up_to').run(sessionId, upTo)
  }

  /** What was said to her at the end of a message about how full it is. It stays there until there is room again, so that what follows doesn't change. */
  told(sessionId: string): { readonly percent: number, readonly at: ReadonlyMap<number, string> } {
    const rows = this.db.prepare('SELECT message_id AS id, percent, text FROM context_told WHERE session_id = ?').all(sessionId) as { id: number, percent: number, text: string }[]
    return { percent: Math.max(0, ...rows.map(({ percent }) => percent)), at: new Map(rows.map(({ id, text }) => [id, text])) }
  }

  tell(sessionId: string, messageId: number, percent: number, text: string): void {
    this.db.prepare('INSERT OR REPLACE INTO context_told (session_id, message_id, percent, text) VALUES (?, ?, ?, ?)').run(sessionId, messageId, percent, text)
  }
}
