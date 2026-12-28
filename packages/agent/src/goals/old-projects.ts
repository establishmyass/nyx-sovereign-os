/**
 * The projects of earlier versions, with their fixed steps. Their file stays as it was, so that an older Nyx still finds
 * everything there. Only the end of a project is noted in it, so that she doesn't do the work once more.
 * @module @nyx-os/agent/goals/old-projects
 */

import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { openPrivateDatabase } from '@nyx-os/kernel'
import type { GoalChange, GoalStore } from './store.ts'

interface OldProject { readonly id: string, readonly title: string, readonly objective: string, readonly status: string, readonly priority: number, readonly blocker_reason: string, readonly deliverable_summary: string, readonly created_at: number, readonly updated_at: number }
interface OldStep { readonly title: string, readonly verification: string, readonly status: string, readonly evidence: string }
export interface OldLesson { readonly id: string, readonly rule: string, readonly wentWrong: string, readonly fits: string }

const hasTable = (db: DatabaseSync, name: string): boolean => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined

function open<T>(path: string | undefined, read: (db: DatabaseSync) => T, otherwise: T): T {
  if (path === undefined || !existsSync(path)) return otherwise
  const db = openPrivateDatabase(path)
  try { return read(db) } finally { db.close() }
}

/** The steps become her notes. She sees what is done and what isn't, and may go another way now. */
function toGoal(project: OldProject, steps: readonly OldStep[]): { readonly notes: string, readonly doneWhen: string, readonly change: GoalChange } {
  const notes = steps.map(step => `- [${step.status === 'verified' ? 'x' : ' '}] ${step.title}${step.verification === '' ? '' : ` (done when: ${step.verification})`}${step.status === 'verified' && step.evidence !== '' ? `: ${step.evidence}` : ''}`).join('\n')
  // It may have waited here for something, and the older version went on without that.
  const status = ({ active: 'active', blocked: 'asking', paused: 'paused', completed: 'done', failed: 'dropped' } as const)[project.status] ?? 'paused'
  return {
    notes,
    doneWhen: '',
    change: { notes, status, waitUntil: 0, question: status === 'asking' ? 'stuck' : '', why: status === 'asking' ? project.blocker_reason : '', result: project.deliverable_summary, createdAt: project.created_at, updatedAt: project.updated_at },
  }
}

/** Take over what is there, and what an older version did with it since the last time. */
export function takeOver(path: string | undefined, store: GoalStore, limits: { readonly limitUsd: number, readonly limitTurns: number }): number {
  return open(path, (db) => {
    if (!hasTable(db, 'missions') || !hasTable(db, 'mission_steps')) return 0
    let count = 0
    for (const project of db.prepare('SELECT * FROM missions ORDER BY created_at').all() as unknown as OldProject[]) {
      const seen = store.oldSeen(project.id)
      if (seen !== undefined && project.updated_at <= seen) continue
      const { notes, doneWhen, change } = toGoal(project, db.prepare('SELECT title, verification, status, evidence FROM mission_steps WHERE mission_id = ? ORDER BY step_index').all(project.id) as unknown as OldStep[])
      if (seen === undefined) store.add({ title: project.title, wish: project.objective, doneWhen, notes, priority: project.priority, ...limits }, project.created_at, { id: project.id, seen: project.updated_at, change })
      else {
        // An answer of the owner went into the text of the project there.
        const { wish } = store.need(project.id)
        const isKnown = project.objective === '' || wish.includes(project.objective)
        store.change(project.id, { ...change, ...(isKnown ? {} : { wish: `${wish}\n\nWith the older version it became this:\n${project.objective}` }), notes: `${store.need(project.id).notes}\n\nAn older version of Nyx went on with it. Its steps now:\n${notes}`.trim() }, project.updated_at)
        store.setOldSeen(project.id, project.updated_at)
      }
      count += 1
    }
    return count
  }, 0)
}

/** Note the end of a project there, if it came from there. */
export function noteEnd(path: string | undefined, store: GoalStore, id: string, now: number): void {
  if (store.oldSeen(id) === undefined) return
  const { status, result } = store.need(id)
  open(path, (db) => {
    db.prepare("UPDATE missions SET status = ?, blocker_reason = '', deliverable_summary = ?, updated_at = ? WHERE id = ?").run(status === 'done' ? 'completed' : 'failed', result, now, id)
    store.setOldSeen(id, now)
  }, undefined)
}

/** What the first versions noted after a mistake. */
export const oldLessons = (path: string | undefined): OldLesson[] => open(path, db => hasTable(db, 'mission_reflections')
  ? db.prepare('SELECT id, preventive_rule AS rule, failure_summary AS wentWrong, trigger_pattern AS fits FROM mission_reflections ORDER BY created_at').all() as unknown as OldLesson[]
  : [], [])
