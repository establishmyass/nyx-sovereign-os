/**
 * Append-only SQLite audit ledger protected by a SHA-256 hash chain from genesis.
 * @module @nyx-os/sentinel/audit
 */

import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { NyxError } from '@nyx-os/kernel'
import type { AuditEntry, AuditVerifyResult } from './types.ts'

/** Sentinel genesis hash linking the first audit row. */
export const GENESIS_HASH = '0'.repeat(64)

type SqlRow = Record<string, SQLOutputValue>

function asString(value: SQLOutputValue | undefined): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: SQLOutputValue | undefined): number {
  return typeof value === 'number' ? value : 0
}

/**
 * Compute the deterministic SHA-256 digest binding an audit row to its predecessor.
 * @param entry - fields covered by the integrity hash.
 * @returns lowercase hexadecimal SHA-256 digest.
 */
export function computeEntryHash(entry: {
  readonly prevHash: string
  readonly timestamp: number
  readonly sessionId: string
  readonly toolName: string
  readonly decision: string
  readonly actor: string
  readonly reason: string
}, version: 1 | 2 = 2): string {
  const fields = [
    entry.prevHash,
    String(entry.timestamp),
    entry.sessionId,
    entry.toolName,
    entry.decision,
    entry.actor,
    entry.reason,
  ]
  const payload = version === 1 ? fields.join('|') : JSON.stringify(['nyx-audit-v2', ...fields])
  return createHash('sha256').update(payload).digest('hex')
}

function rowToEntry(row: SqlRow): AuditEntry {
  return {
    seq: asNumber(row.seq),
    timestamp: asNumber(row.timestamp),
    sessionId: asString(row.session_id),
    toolName: asString(row.tool_name),
    decision: asString(row.decision),
    actor: asString(row.actor),
    reason: asString(row.reason),
    prevHash: asString(row.prev_hash),
    entryHash: asString(row.entry_hash),
  }
}

/** Append-only cryptographic audit ledger backed by `node:sqlite`. */
export class SentinelAuditLedger {
  private readonly db: DatabaseSync
  private closed = false

  /**
   * @param dbPath - filesystem path for the audit ledger database, or `:memory:`.
   */
  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
      chmodSync(dbPath, 0o600)
    }
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        decision TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        encoding INTEGER NOT NULL DEFAULT 1,
        entry_hash TEXT NOT NULL
      ) STRICT;
    `)
    this.transaction(() => {
      if (!this.db.prepare('PRAGMA table_info(audit_log)').all().some(col => col.name === 'encoding')) {
        this.db.exec('ALTER TABLE audit_log ADD COLUMN encoding INTEGER NOT NULL DEFAULT 1')
      }
    })
  }

  private transaction<T>(act: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = act()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new NyxError('Sentinel audit ledger is closed.', 'SENTINEL_AUDIT_CLOSED')
    }
  }

  /** The names of all tools that ran, since the first day. */
  toolsThatRan(): string[] {
    this.ensureOpen()
    return (this.db.prepare("SELECT DISTINCT tool_name FROM audit_log WHERE decision IN ('allow', 'approval-approve', 'approval-trust')").all() as SqlRow[]).map(row => asString(row.tool_name))
  }

  /**
   * Append a tamper-evident audit entry chained to the latest stored digest.
   * @param input - decision record fields.
   * @returns the committed {@link AuditEntry}.
   */
  append(input: {
    readonly sessionId: string
    readonly toolName: string
    readonly decision: string
    readonly actor: string
    readonly reason: string
    readonly timestamp?: number
  }): AuditEntry {
    this.ensureOpen()
    return this.transaction(() => {
      const prevRow = this.db.prepare(
        'SELECT entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1',
      ).get() as SqlRow | undefined
      const prevHash = prevRow !== undefined ? asString(prevRow.entry_hash) : GENESIS_HASH
      const timestamp = input.timestamp ?? Date.now()
      const entryHash = computeEntryHash({
        prevHash,
        timestamp,
        sessionId: input.sessionId,
        toolName: input.toolName,
        decision: input.decision,
        actor: input.actor,
        reason: input.reason,
      })
      const result = this.db.prepare(`
        INSERT INTO audit_log (timestamp, session_id, tool_name, decision, actor, reason, prev_hash, entry_hash, encoding)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2)
      `).run(timestamp, input.sessionId, input.toolName, input.decision, input.actor, input.reason, prevHash, entryHash)
      const seq = typeof result.lastInsertRowid === 'bigint'
        ? Number(result.lastInsertRowid)
        : result.lastInsertRowid
      return {
        seq,
        timestamp,
        sessionId: input.sessionId,
        toolName: input.toolName,
        decision: input.decision,
        actor: input.actor,
        reason: input.reason,
        prevHash,
        entryHash,
      }
    })
  }

  /**
   * Read the most recent audit rows in reverse chronological order.
   * @param limit - maximum rows to return (clamped 1-200).
   * @returns recent audit entries.
   */
  recent(limit: number = 50): AuditEntry[] {
    this.ensureOpen()
    const clamped = Math.max(1, Math.min(200, Math.trunc(limit)))
    const rows = this.db.prepare(
      'SELECT * FROM audit_log ORDER BY seq DESC LIMIT ?',
    ).all(clamped) as SqlRow[]
    return rows.map(rowToEntry)
  }

  /**
   * Recompute and verify the entire SHA-256 hash chain from genesis.
   * Detects any altered field or deleted intermediate row.
   * @returns verification outcome and first broken sequence number if tampered.
   */
  verifyChain(): AuditVerifyResult {
    this.ensureOpen()
    const rows = this.db.prepare('SELECT * FROM audit_log ORDER BY seq ASC').all() as SqlRow[]
    let expectedPrev = GENESIS_HASH
    for (const row of rows) {
      const entry = rowToEntry(row)
      if (entry.prevHash !== expectedPrev) {
        return {
          ok: false,
          count: rows.length,
          brokenAtSeq: entry.seq,
          detail: `Previous hash mismatch at seq ${entry.seq} (possible row deletion or reordering).`,
        }
      }
      const recomputed = row.encoding === 1 || row.encoding === 2 ? computeEntryHash(entry, row.encoding) : undefined
      if (entry.entryHash !== recomputed) {
        return {
          ok: false,
          count: rows.length,
          brokenAtSeq: entry.seq,
          detail: `Digest mismatch at seq ${entry.seq} (entry content modified).`,
        }
      }
      expectedPrev = entry.entryHash
    }
    return { ok: true, count: rows.length }
  }

  /** Close the audit ledger SQLite connection. Idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
