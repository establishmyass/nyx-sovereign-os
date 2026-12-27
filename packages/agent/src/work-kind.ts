/**
 * Which kind of work a turn is, which model does it, and what became of it. The router keeps all three, so that it can
 * choose better the next time.
 * @module @nyx-os/agent/work-kind
 */

import { explainLlmProblem } from '@nyx-os/llm'
import type { ModelRoleId, WorkKind } from '@nyx-os/router'
import type { LiveRun } from './live-runs.ts'
import type { AgentParts, Route } from './parts.ts'
import type { SessionRecord } from './session-store.ts'
import type { AgentChatRequest, AgentChatResult } from './types.ts'

/** With these the model itself gave nothing. A full account or a dead line says nothing against it. */
const GAVE_NOTHING: ReadonlySet<string> = new Set(['stuck', 'empty', 'declined'])

export function chooseModel(parts: AgentParts, run: LiveRun, req: AgentChatRequest, session: SessionRecord, role: ModelRoleId): Route {
  const chosen = (req.routeOverride ?? session.routeOverride)?.trim() || undefined
  const plain = parts.routeFor(role, chosen)
  const { router } = parts
  if (router === undefined) return { ...plain, ...(req.reasoningEffort === undefined ? {} : { effort: req.reasoningEffort }) }
  return router.chooseFor({
    kind: kindOf(parts, req, plain.route),
    role,
    runId: run.id,
    sessionId: run.sessionId,
    words: req.about ?? req.message,
    isAgain: req.replaces !== undefined,
    ...(chosen === undefined ? {} : { route: chosen }),
    ...(req.reasoningEffort === undefined ? {} : { effort: req.reasoningEffort }),
  })
}

function kindOf({ llm }: AgentParts, { work, actor, teammateId, attachments }: AgentChatRequest, route: string): WorkKind {
  if (work !== undefined) return work
  if (actor === 'scheduler') return 'plan'
  if (actor === 'subagent' || teammateId !== undefined) return 'helper'
  return attachments?.some(item => item.kind === 'image') === true && !llm.seesPictures(route) ? 'picture' : 'chat'
}

/** Do the turn, and write down how it ended. */
export async function noteOutcome({ router }: AgentParts, { sessionId, clock, controller }: LiveRun, turn: () => Promise<AgentChatResult>): Promise<AgentChatResult> {
  try {
    const result = await turn()
    router?.noteEnd(sessionId, { ended: 'done', route: result.routeUsed, steps: result.steps, ms: clock.workedMs })
    return result
  } catch (error) {
    const isOwners = String(controller.signal.reason).includes('Stopped by the owner')
    const gaveNothing = GAVE_NOTHING.has(explainLlmProblem(error)?.kind ?? '')
    router?.noteEnd(sessionId, { ended: controller.signal.aborted ? 'stopped' : 'failed', steps: 0, ms: clock.workedMs, ...(isOwners ? { verdict: 'stopped' as const } : gaveNothing ? { verdict: 'gave-nothing' as const } : {}) })
    throw error
  }
}
