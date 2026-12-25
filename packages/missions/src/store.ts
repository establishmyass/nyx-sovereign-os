/**
 * Durable SQLite store for autonomous multi-stage missions and step evidence.
 * @module @nyx-os/missions/store
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { brandString } from '@nyx-os/kernel'
import { NyxError } from '@nyx-os/kernel'
import type {
  CreateMissionInput,
  MissionId,
  MissionRecord,
  MissionStatus,
  MissionStepRecord,
  MissionStepStatus,
  UpdateMissionStepInput,
} from './types.ts'

type SqlRow = Record<string, SQLOutputValue>

const VALID_MISSION_STATUSES = new Set<MissionStatus>(['active', 'blocked', 'paused', 'completed', 'failed'])
const VALID_STEP_STATUSES = new Set<MissionStepStatus>(['pending', 'in_progress', 'verified', 'blocked'])

/** Raised on invalid mission arguments or state transitions. */
export class MissionError extends NyxError {
  constructor(message: string, code: string = 'MISSION_ERROR') {
    super(message, code)
  }
}

function asString(value: SQLOutputValue | undefined): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: SQLOutputValue | undefined): number {
  return typeof value === 'number' ? value : 0
}

function parseMissionStatus(raw: string): MissionStatus {
  if (VALID_MISSION_STATUSES.has(raw as MissionStatus)) return raw as MissionStatus
  return 'active'
}

function parseStepStatus(raw: string): MissionStepStatus {
  if (VALID_STEP_STATUSES.has(raw as MissionStepStatus)) return raw as MissionStepStatus
  return 'pending'
}

function rowToStep(row: SqlRow): MissionStepRecord {
  return {
    missionId: brandString<MissionId>(asString(row.mission_id)),
    stepIndex: asNumber(row.step_index),
    title: asString(row.title),
    verification: asString(row.verification),
    status: parseStepStatus(asString(row.status)),
    evidence: asString(row.evidence),
    updatedAt: asNumber(row.updated_at),
  }
}

/** Local SQLite store backing {@link MissionAutonomyService}. */
export class MissionStore {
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
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        priority INTEGER NOT NULL DEFAULT 3,
        blocker_reason TEXT NOT NULL DEFAULT '',
        deliverable_summary TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS mission_steps (
        mission_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        title TEXT NOT NULL,
        verification TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        evidence TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (mission_id, step_index),
        FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
      ) STRICT;
    `)
  }

  private ensureOpen(): void {
    if (this.closed) throw new MissionError('Mission store is closed.', 'MISSION_STORE_CLOSED')
  }

  private hydrateMission(row: SqlRow): MissionRecord {
    const id = asString(row.id)
    const stepRows = this.db.prepare(
      'SELECT * FROM mission_steps WHERE mission_id = ? ORDER BY step_index ASC',
    ).all(id) as SqlRow[]
    return {
      id: brandString<MissionId>(id),
      title: asString(row.title),
      objective: asString(row.objective),
      status: parseMissionStatus(asString(row.status)),
      priority: asNumber(row.priority),
      blockerReason: asString(row.blocker_reason),
      deliverableSummary: asString(row.deliverable_summary),
      steps: stepRows.map(rowToStep),
      createdAt: asNumber(row.created_at),
      updatedAt: asNumber(row.updated_at),
    }
  }

  /**
   * Create a new durable mission with ordered verifiable steps.
   * @param input - mission fields and steps.
   * @returns created {@link MissionRecord}.
   */
  createMission(input: CreateMissionInput): MissionRecord {
    this.ensureOpen()
    const title = input.title.trim()
    const objective = input.objective.trim()
    if (title.length === 0 || objective.length === 0) {
      throw new MissionError('Mission title and objective must be non-empty.')
    }
    if (input.steps.length === 0) {
      throw new MissionError('Mission requires at least one step.')
    }
    const priority = Math.max(1, Math.min(5, Math.round(input.priority ?? 3)))
    const now = Date.now()
    const id = `msn_${randomUUID()}`

    this.db.prepare(`
      INSERT INTO missions (id, title, objective, status, priority, blocker_reason, deliverable_summary, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, '', '', ?, ?)
    `).run(id, title, objective, priority, now, now)

    const insertStep = this.db.prepare(`
      INSERT INTO mission_steps (mission_id, step_index, title, verification, status, evidence, updated_at)
      VALUES (?, ?, ?, ?, 'pending', '', ?)
    `)
    input.steps.forEach((step, index) => {
      const stepTitle = step.title.trim()
      if (stepTitle.length === 0) throw new MissionError(`Step ${index} title cannot be empty.`)
      insertStep.run(id, index, stepTitle, step.verification?.trim() ?? '', now)
    })

    const row = this.db.prepare('SELECT * FROM missions WHERE id = ?').get(id) as SqlRow
    return this.hydrateMission(row)
  }

  /**
   * Update a single step's status and verification evidence.
   * @param input - target mission, step index, new status, and optional evidence.
   * @returns updated mission record.
   */
  updateStep(input: UpdateMissionStepInput): MissionRecord {
    this.ensureOpen()
    if (!VALID_STEP_STATUSES.has(input.status)) {
      throw new MissionError(`Unsupported step status "${input.status}".`)
    }
    const now = Date.now()
    const result = this.db.prepare(`
      UPDATE mission_steps
      SET status = ?, evidence = ?, updated_at = ?
      WHERE mission_id = ? AND step_index = ?
    `).run(input.status, input.evidence?.trim() ?? '', now, input.missionId, input.stepIndex)
    if (result.changes === 0) {
      throw new MissionError(`Step ${input.stepIndex} not found in mission "${input.missionId}".`, 'MISSION_NOT_FOUND')
    }
    this.db.prepare('UPDATE missions SET updated_at = ? WHERE id = ?').run(now, input.missionId)
    const row = this.db.prepare('SELECT * FROM missions WHERE id = ?').get(input.missionId) as SqlRow
    return this.hydrateMission(row)
  }

  /**
   * Transition a mission to `blocked` with an explicit operator-facing reason.
   * @param missionId - target mission id.
   * @param reason - blocking condition needing human decision.
   * @returns updated mission record.
   */
  markBlocked(missionId: string, reason: string): MissionRecord {
    this.ensureOpen()
    const now = Date.now()
    const res = this.db.prepare(
      'UPDATE missions SET status = \'blocked\', blocker_reason = ?, updated_at = ? WHERE id = ?',
    ).run(reason.trim(), now, missionId)
    if (res.changes === 0) throw new MissionError(`Mission "${missionId}" not found.`, 'MISSION_NOT_FOUND')
    const row = this.db.prepare('SELECT * FROM missions WHERE id = ?').get(missionId) as SqlRow
    return this.hydrateMission(row)
  }

  /** Go on with a stuck mission. What the owner said stays with its goal, so that every later step knows it. */
  resume(missionId: string, answer: string): MissionRecord {
    const mission = this.getMission(missionId)
    if (mission === undefined) throw new MissionError(`Mission "${missionId}" not found.`, 'MISSION_NOT_FOUND')
    if (mission.status === 'completed') throw new MissionError('This mission is finished.')
    if (answer.trim() !== '') {
      this.db.prepare('UPDATE missions SET objective = ? WHERE id = ?').run(`${mission.objective}\nThe owner added: ${answer.trim()}`, missionId)
    }
    this.db.prepare('UPDATE mission_steps SET status = \'pending\' WHERE mission_id = ? AND status = \'blocked\'').run(missionId)
    return this.setStatus(missionId, 'active')
  }

  /**
   * Set a mission's status directly (`active`, `paused`, `failed`).
   * @param missionId - target mission id.
   * @param status - target status.
   * @returns updated mission record.
   */
  setStatus(missionId: string, status: Exclude<MissionStatus, 'completed'>): MissionRecord {
    this.ensureOpen()
    const now = Date.now()
    const clearBlocker = status === 'active' ? '' : undefined
    const res = clearBlocker !== undefined
      ? this.db.prepare('UPDATE missions SET status = ?, blocker_reason = ?, updated_at = ? WHERE id = ?')
        .run(status, clearBlocker, now, missionId)
      : this.db.prepare('UPDATE missions SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, now, missionId)
    if (res.changes === 0) throw new MissionError(`Mission "${missionId}" not found.`, 'MISSION_NOT_FOUND')
    const row = this.db.prepare('SELECT * FROM missions WHERE id = ?').get(missionId) as SqlRow
    return this.hydrateMission(row)
  }

  /**
   * Complete a mission after verifying all steps are marked `verified` (unless `force` is true).
   * @param missionId - target mission id.
   * @param summary - concise deliverable report sent to the owner.
   * @param force - skip the verified-steps precondition when explicitly requested.
   * @returns completed mission record.
   */
  completeMission(missionId: string, summary: string, force: boolean = false): MissionRecord {
    this.ensureOpen()
    const existing = this.getMission(missionId)
    if (existing === undefined) throw new MissionError(`Mission "${missionId}" not found.`, 'MISSION_NOT_FOUND')
    if (!force) {
      const incomplete = existing.steps.filter(step => step.status !== 'verified')
      if (incomplete.length > 0) {
        const list = incomplete.map(step => `#${step.stepIndex} ${step.title} (${step.status})`).join(', ')
        throw new MissionError(`Cannot complete mission with unverified steps: ${list}`, 'MISSION_INCOMPLETE')
      }
    }
    const now = Date.now()
    this.db.prepare(
      'UPDATE missions SET status = \'completed\', blocker_reason = \'\', deliverable_summary = ?, updated_at = ? WHERE id = ?',
    ).run(summary.trim(), now, missionId)
    const row = this.db.prepare('SELECT * FROM missions WHERE id = ?').get(missionId) as SqlRow
    return this.hydrateMission(row)
  }

  /**
   * Fetch one mission by id including all ordered steps.
   * @param missionId - mission identifier.
   * @returns mission record, or `undefined`.
   */
  getMission(missionId: string): MissionRecord | undefined {
    this.ensureOpen()
    const row = this.db.prepare('SELECT * FROM missions WHERE id = ?').get(missionId) as SqlRow | undefined
    return row === undefined ? undefined : this.hydrateMission(row)
  }

  /**
   * List missions ordered by priority and recency.
   * @param status - optional status filter.
   * @returns matching missions.
   */
  listMissions(status?: MissionStatus): MissionRecord[] {
    this.ensureOpen()
    const rows = status === undefined
      ? this.db.prepare('SELECT * FROM missions ORDER BY CASE status WHEN \'active\' THEN 0 WHEN \'blocked\' THEN 1 WHEN \'paused\' THEN 2 ELSE 3 END, priority DESC, updated_at DESC LIMIT 100').all() as SqlRow[]
      : this.db.prepare('SELECT * FROM missions WHERE status = ? ORDER BY priority DESC, updated_at DESC LIMIT 100').all(status) as SqlRow[]
    return rows.map(row => this.hydrateMission(row))
  }

  /** What earlier versions noted after a mistake. The table stays as it was. */
  oldLessons(): { id: string, rule: string, wentWrong: string, fits: string }[] {
    this.ensureOpen()
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'mission_reflections'").get() === undefined) return []
    return this.db.prepare('SELECT id, preventive_rule AS rule, failure_summary AS wentWrong, trigger_pattern AS fits FROM mission_reflections ORDER BY created_at').all() as unknown as { id: string, rule: string, wentWrong: string, fits: string }[]
  }

  /** Close the underlying SQLite connection. Idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
