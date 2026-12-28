/**
 * An owner's review belongs to an interrupted operation, never to a model turn or to free text.
 * @module @nyx-os/agent/goals/reviews
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { InterruptedStep } from './changes.ts'

export type Resolution = 'hold' | 'applied' | 'retry'
export interface Operation { readonly sessionId: string, readonly callId: string, readonly tool: string }

// Mail, connector and draft workflows can reach the same destination via different tools.
const family = (tool: string): string => {
  if (['mail_draft', 'calendar_draft', 'calendar_remove', 'connector_execute', 'draft_stage', 'draft_decide'].includes(tool)) return 'delivery'
  if (['fs_write', 'fs_edit', 'file'].includes(tool)) return 'file'
  return tool
}

// The original arguments already live in the agent's history. Keep only an equality check here.
function intent(args: unknown): string {
  return createHash('sha256').update(JSON.stringify(args, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value)).digest('hex')
}

export class GoalReviews {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS goal_reviews (
      goal TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE, session TEXT NOT NULL, call TEXT NOT NULL,
      tool TEXT NOT NULL, family TEXT NOT NULL, intent TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'hold' CHECK(state IN ('hold','applied','retry','used','verified')),
      attempt TEXT NOT NULL DEFAULT '', attempt_call TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(goal, session, call)
    ) STRICT`)
  }

  remember(goal: string, items: readonly InterruptedStep[]): void {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO goal_reviews(goal,session,call,tool,family,intent)
      SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM goal_reviews WHERE goal=? AND attempt=? AND attempt_call=?)`)
    for (const [index, { sessionId, step }] of items.entries()) {
      let digest = ''
      const call = step.callId || `missing-${index}`
      if (/^[1-9]\d*:\d+$/.test(call)) {
        try {
          const args = JSON.parse(step.input) as Record<string, unknown>
          if ((step.tool === 'schedule_manage' && args.op === 'create') || step.tool === 'mail_draft') digest = intent(args)
        } catch { /* Missing or opaque input cannot authorize a retry. */ }
      }
      insert.run(goal, sessionId, call, step.tool, family(step.tool), digest, goal, sessionId, call)
    }
  }

  /** Automatic continuation requires a first, isolated delivery with no prior review. */
  canResumeMail(goal: string, items: readonly InterruptedStep[]): boolean {
    return items.filter(item => family(item.step.tool) === 'delivery').length === 1 &&
      !this.db.prepare("SELECT 1 FROM goal_reviews WHERE goal=? AND (family='delivery' OR state IN ('hold','retry','used'))").get(goal)
  }

  /** A subsequent crash belongs to the replacement. Its retired predecessor
   * must not acquire a second permit, or mask the replacement's own receipt. */
  replaced(goal: string, session: string, call: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM goal_reviews WHERE goal=? AND session=? AND call=? AND tool='mail_draft' AND state IN ('used','verified') AND attempt<>'' AND attempt_call<>''")
      .get(goal, session, call)
  }

  pending(goal: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM goal_reviews WHERE goal=? AND state IN ('hold','retry','used')").get(goal)
  }

  retryable(goal: string): Operation | undefined {
    const rows = this.db.prepare(`SELECT session AS sessionId,call AS callId,tool,intent,state FROM goal_reviews
      WHERE goal=? AND state IN ('hold','retry','used') LIMIT 2`).all(goal)
    const row = rows[0]
    if (rows.length !== 1 || !row?.intent || row.state !== 'hold') return undefined
    if (Number(this.db.prepare('SELECT count(*) AS n FROM goal_reviews WHERE goal=? AND family=?').get(goal, family(String(row.tool)))?.n) !== 1) return undefined
    return { sessionId: String(row.sessionId), callId: String(row.callId), tool: String(row.tool) }
  }

  resolve(goal: string, resolution: 'applied' | 'retry'): void {
    this.db.prepare("UPDATE goal_reviews SET state=? WHERE goal=? AND state IN ('hold','retry','used')").run(resolution, goal)
  }

  /** One durable claim before dispatch. Even if the process dies at the next instruction the permit is spent. */
  allow(goal: string, session: string, call: string | undefined, tool: string, args: Record<string, unknown>, automatic?: Operation): boolean {
    if (tool === 'schedule_manage' && args.op === 'list') return true
    const rows = this.db.prepare('SELECT state FROM goal_reviews WHERE goal=? AND family=?').all(goal, family(tool))
    if (!rows.length) return true
    if (automatic && tool === 'mail_draft' && call && /^[1-9]\d*:\d+$/.test(call) && rows.length === 1 && rows[0]?.state === 'hold') {
      // The permission is in memory for one active turn. A crash leaves a hold,
      // never a transferable automatic grant.
      return this.db.prepare("UPDATE goal_reviews SET state='used',attempt=?,attempt_call=? WHERE goal=? AND session=? AND call=? AND tool=? AND state='hold' AND intent=? AND session<>?")
        .run(session, call, goal, automatic.sessionId, automatic.callId, tool, intent(args), session).changes === 1
    }
    if (rows.length !== 1 || rows[0]?.state !== 'retry' || !call || !/^[1-9]\d*:\d+$/.test(call)) return false
    return this.db.prepare(`UPDATE goal_reviews SET state='used',attempt=?,attempt_call=?
      WHERE goal=? AND tool=? AND state='retry' AND intent=? AND session<>?`)
      .run(session, call, goal, tool, intent(args), session).changes === 1
  }

  origin(session: string, call: string, tool: string): Operation | undefined {
    const row = this.db.prepare(`SELECT session,call FROM goal_reviews WHERE attempt=? AND attempt_call=? AND tool=? AND state='used'`).get(session, call, tool)
    return row ? { sessionId: String(row.session), callId: String(row.call), tool } : undefined
  }

  verified(goal: string, session: string, call: string, tool: string): void {
    this.db.prepare(`UPDATE goal_reviews SET state='verified' WHERE goal=? AND tool=?
      AND ((state IN ('hold','retry') AND session=? AND call=?) OR (state='used' AND attempt=? AND attempt_call=?))`)
      .run(goal, tool, session, call, session, call)
  }

  /** If the model skipped the retry, another attempt still needs a new explicit decision. */
  wait(goal: string, close = false): boolean {
    if (close) this.db.prepare("UPDATE goal_reviews SET state='hold' WHERE goal=? AND state='retry'").run(goal)
    return !!this.db.prepare("SELECT 1 FROM goal_reviews WHERE goal=? AND state IN ('hold','used')").get(goal)
  }
}
