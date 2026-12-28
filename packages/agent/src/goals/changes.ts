/**
 * The decision to mutate a file is durable before the workspace may replace it.
 * Keep only digests in this journal. A model tool-call id is not a stable key.
 * @module @nyx-os/agent/goals/changes
 */
import type { DatabaseSync } from 'node:sqlite'
import type { FileChange } from '@nyx-os/workspace'
import type { GoalEvent, GoalStep } from './types.ts'

type Plan = FileChange & { readonly sessionId: string, readonly callId: string }
export interface InterruptedStep { readonly sessionId: string, checked: boolean, step: GoalStep, plan?: Plan }

export class GoalChanges {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_change_sessions (
        session TEXT PRIMARY KEY, goal TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS goal_file_changes (
        session TEXT NOT NULL REFERENCES goal_change_sessions(session) ON DELETE CASCADE,
        call TEXT NOT NULL, path TEXT NOT NULL, intent TEXT NOT NULL,
        prior TEXT, desired TEXT NOT NULL, unresolved INTEGER NOT NULL DEFAULT 0, confirmed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(session, call)
      );
      CREATE TABLE IF NOT EXISTS goal_outputs (
        goal TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE, path TEXT NOT NULL, digest TEXT, PRIMARY KEY(goal, path)
      );
    `)
  }

  start(goal: string, session: string): void {
    this.db.prepare('INSERT INTO goal_change_sessions (session, goal) VALUES (?, ?)').run(session, goal)
  }

  prepare(session: string, call: string, { path, before, after, intent }: FileChange): void {
    this.db.prepare('INSERT INTO goal_file_changes (session, call, path, intent, prior, desired) VALUES (?, ?, ?, ?, ?, ?)')
      .run(session, call, path, intent, before, after)
  }

  inspected(plan: Plan, unresolved: boolean, applied: boolean): void {
    this.db.prepare('UPDATE goal_file_changes SET unresolved=?, confirmed=max(confirmed, ?) WHERE session=? AND call=?').run(Number(unresolved), Number(applied), plan.sessionId, plan.callId)
  }

  /** Only relinquish the uncertain paths the owner was asked about. A verified edit next to a lost mail ACK stays protected. */
  releaseUnconfirmed(goal: string): void {
    this.db.prepare(`DELETE FROM goal_file_changes WHERE session IN (SELECT session FROM goal_change_sessions WHERE goal=?)
      AND path IN (SELECT path FROM goal_file_changes JOIN goal_change_sessions USING(session) WHERE goal=? AND unresolved=1)`)
      .run(goal, goal)
  }

  /** Last prepared change per path is the one we can observe on disk. Preserve earlier intents for replay protection. */
  attach(goal: string, turns: readonly GoalEvent[], checked: number, interrupted: InterruptedStep[]): Plan[] {
    const plans: Plan[] = []
    const latest = new Map<string, InterruptedStep>()
    for (const { n, text: sessionId } of turns) {
      const tracked = this.db.prepare('SELECT 1 FROM goal_change_sessions WHERE session=? AND goal=?').get(sessionId, goal)
      const steps = interrupted.filter(item => item.sessionId === sessionId && ['fs_write', 'fs_edit'].includes(item.step.tool))
      if (!tracked) {
        // Older installations cannot distinguish a lost result from a call that never reached the writer.
        for (const item of steps) if (item.step.uncertainChange) item.step = { ...item.step, unknownDelivery: true }
        continue
      }
      const rows = this.db.prepare('SELECT session AS sessionId, call AS callId, path, intent, CASE WHEN confirmed THEN desired ELSE prior END AS "before", desired AS "after" FROM goal_file_changes WHERE session=? ORDER BY rowid')
        .all(sessionId) as unknown as Plan[]
      for (const plan of rows) {
        const item = steps.find(entry => entry.step.callId === plan.callId)
        if (!item) {
          if (n > checked) interrupted.push({ sessionId, checked: false, step: { tool: 'file', input: '{}', output: 'Missing original operation.', ok: false, unknownDelivery: true } })
          continue
        }
        item.checked = false
        plans.push(plan)
        latest.set(plan.path, item)
        item.plan = plan
      }
      for (const item of steps) {
        if (!item.checked && !item.plan && item.step.uncertainChange) item.step = { ...item.step, ok: false, output: 'No write was prepared. Recheck whether the file needs a change.' }
      }
    }
    for (const item of interrupted) {
      if (item.plan && latest.get(item.plan.path) !== item) {
        delete item.plan
        item.step = { ...item.step, ok: false, output: 'Superseded by another write. Do not repeat this one.' }
      }
    }
    return plans
  }

  stage(goal: string, paths: readonly string[], proofs: ReadonlyMap<string, string>): void {
    const add = this.db.prepare(`INSERT INTO goal_outputs (goal, path, digest) VALUES (?, ?, ?)
      ON CONFLICT(goal, path) DO UPDATE SET digest=coalesce(excluded.digest, goal_outputs.digest)`)
    for (const path of new Set([...paths, ...proofs.keys()])) add.run(goal, path, proofs.get(path) ?? null)
  }

  finish(goal: string): void {
    this.db.prepare('DELETE FROM goal_change_sessions WHERE goal=?').run(goal)
  }

  outputs(goal: string): ReadonlyMap<string, string | null> {
    return new Map(this.db.prepare('SELECT path, digest FROM goal_outputs WHERE goal=? ORDER BY rowid LIMIT 25')
      .all(goal).map(row => [String(row.path), typeof row.digest === 'string' ? row.digest : null]))
  }

  clear(goal: string): void {
    this.db.prepare('DELETE FROM goal_outputs WHERE goal=?').run(goal)
    this.db.prepare('DELETE FROM goal_change_sessions WHERE goal=?').run(goal)
  }
}
