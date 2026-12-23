/**
 * SQLite persistence layer for Sovereign Cortex sleep-time dream journals.
 * @module @nyx-os/cortex/store
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { brandString } from '@nyx-os/kernel'
import { NyxError } from '@nyx-os/kernel'
import type { DreamId, DreamJournalRecord, DreamTrigger } from './types.ts'

type SqlRow = Record<string, SQLOutputValue>

function asString(value: SQLOutputValue | undefined): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: SQLOutputValue | undefined): number {
  return typeof value === 'number' ? value : 0
}

function parseTrigger(raw: string): DreamTrigger {
  if (raw === 'manual' || raw === 'scheduled' || raw === 'tool') return raw
  return 'manual'
}

function rowToDream(row: SqlRow): DreamJournalRecord {
  return {
    id: brandString<DreamId>(asString(row.id)),
    trigger: parseTrigger(asString(row.trigger)),
    createdAt: asNumber(row.created_at),
    mergedDuplicates: asNumber(row.merged_duplicates),
    prunedStale: asNumber(row.pruned_stale),
    boostedCoreCount: asNumber(row.boosted_core_count),
    overdueCommitments: asNumber(row.overdue_commitments),
    blockedMissions: asNumber(row.blocked_missions),
    quarantinedTools: asNumber(row.quarantined_tools),
    activeTaints: asNumber(row.active_taints),
    offlineNodes: asNumber(row.offline_nodes),
    synthesis: asString(row.synthesis),
  }
}

/** Local owner-only SQLite store persisting Sleep-Time Compute dream journal entries. */
export class CortexStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
      chmodSync(dbPath, 0o600)
    }
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dream_journal (
        id TEXT PRIMARY KEY,
        trigger TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        merged_duplicates INTEGER NOT NULL DEFAULT 0,
        pruned_stale INTEGER NOT NULL DEFAULT 0,
        boosted_core_count INTEGER NOT NULL DEFAULT 0,
        overdue_commitments INTEGER NOT NULL DEFAULT 0,
        blocked_missions INTEGER NOT NULL DEFAULT 0,
        quarantined_tools INTEGER NOT NULL DEFAULT 0,
        active_taints INTEGER NOT NULL DEFAULT 0,
        offline_nodes INTEGER NOT NULL DEFAULT 0,
        synthesis TEXT NOT NULL
      ) STRICT;
    `)
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new NyxError('Cortex dream store is closed.', 'CORTEX_STORE_CLOSED')
    }
  }

  /**
   * Append a synthesized dream cycle entry.
   * @param entry - consolidation counts and reflection narrative.
   * @returns persisted record.
   */
  appendDream(entry: Omit<DreamJournalRecord, 'id'>): DreamJournalRecord {
    this.ensureOpen()
    const id = `drm_${randomUUID()}`
    this.db.prepare(`
      INSERT INTO dream_journal (
        id, trigger, created_at, merged_duplicates, pruned_stale, boosted_core_count,
        overdue_commitments, blocked_missions, quarantined_tools, active_taints, offline_nodes, synthesis
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      entry.trigger,
      entry.createdAt,
      entry.mergedDuplicates,
      entry.prunedStale,
      entry.boostedCoreCount,
      entry.overdueCommitments,
      entry.blockedMissions,
      entry.quarantinedTools,
      entry.activeTaints,
      entry.offlineNodes,
      entry.synthesis,
    )
    const row = this.db.prepare('SELECT * FROM dream_journal WHERE id = ?').get(id) as SqlRow
    return rowToDream(row)
  }

  /**
   * List recent dream journal entries newest first.
   * @param limit - max entries returned (1-100).
   * @returns dream journal records.
   */
  listDreams(limit: number = 20): DreamJournalRecord[] {
    this.ensureOpen()
    const clamped = Math.max(1, Math.min(100, Math.trunc(limit)))
    const rows = this.db.prepare(
      'SELECT * FROM dream_journal ORDER BY created_at DESC LIMIT ?',
    ).all(clamped) as SqlRow[]
    return rows.map(rowToDream)
  }

  /** Return total dream count and latest timestamp. */
  stats(): { totalDreams: number; lastDreamAt: number | null } {
    this.ensureOpen()
    const row = this.db.prepare(
      'SELECT COUNT(*) AS count, MAX(created_at) AS latest FROM dream_journal',
    ).get() as SqlRow
    const latest = typeof row.latest === 'number' ? row.latest : null
    return {
      totalDreams: asNumber(row.count),
      lastDreamAt: latest,
    }
  }

  /** Close the underlying SQLite connection. Idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
