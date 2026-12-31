/**
 * One turn from the message to the complete answer. See `turn.ts` for what the phases are.
 * @module @nyx-os/agent/turn
 */

import type { LiveRun } from '../live-runs.ts'
import { TookTooLongError, type AgentChatRequest, type AgentChatResult } from '../types.ts'
import { driveTurn } from './driver.ts'
import { followUp } from './after.ts'
import { endBeside, hear, somethingNew } from './beside.ts'
import { endOpenSteps, finishStep } from './finish.ts'
import { RepeatedCalls } from './guards.ts'
import { prepare } from './prepare.ts'
import { buildRequest } from './request.ts'
import { streamAnswer } from './stream.ts'
import { resultOf, type Resumed, type TurnContext } from './turn.ts'

export type { Resumed, TurnContext } from './turn.ts'

/** The last step gets this long to say where the work stands. */
const LAST_WORDS_MS = 10 * 60_000

export async function runTurn(ctx: TurnContext, run: LiveRun, req: AgentChatRequest, resumed?: Resumed): Promise<AgentChatResult> {
  const turn = prepare(ctx, run, req, resumed)
  const { maxSteps } = turn
  const { workLimitMs } = run
  const callOffLater = (): (() => void) => !Number.isFinite(run.workLimitMs) ? () => {} : run.clock.after(run.workLimitMs + LAST_WORDS_MS, () => { run.controller.abort(new TookTooLongError()) })
  let callOff = callOffLater()
  const listen = (): boolean => {
    if (!hear(ctx, turn)) return false
    // Whatever the owner adds may take as long as a message of its own.
    turn.maxSteps = turn.steps + maxSteps
    turn.repeated = new RepeatedCalls()
    run.workLimitMs = run.clock.workedMs + workLimitMs
    callOff()
    callOff = callOffLater()
    return true
  }
  let completed = false
  try {
    await driveTurn({
      signal: turn.signal,
      restore: async () => !run.scoped && resumed?.messageSaved === true && await endOpenSteps(ctx, turn),
      prepare: async () => {
        if (turn.steps > 0 || resumed !== undefined) listen()
        return buildRequest(ctx.parts, turn)
      },
      read: (request, received) => streamAnswer(ctx, turn, request, received),
      commit: async answer => await finishStep(ctx, turn, answer) && !ctx.hasPassed(run),
      settle: async fresh => {
        for (const asked of turn.asked.splice(0)) followUp(ctx.parts, { ...turn, req: asked })
        if (run.beside.size === 0) return 'done'
        if (fresh) ctx.answered(run, req, resultOf(turn), turn.parkedOwners)
        run.isIdle = true
        await somethingNew(ctx, turn)
        return listen() ? 'step' : 'settle'
      },
    })
    completed = true
    return resultOf(turn)
  } catch (error) {
    await endBeside(ctx, turn)
    throw error
  } finally {
    callOff()
    const { trial, trialAnswer, trialFailed } = turn.reading
    if (trial) {
      const cleanFinish = completed && !trialFailed && !turn.signal.aborted && !ctx.parts.isStopping
      const cleanSessions = !ctx.parts.sentinel?.hasOutsideText(turn.session.id)
        && !(trial.sourceSessionId !== '' && ctx.parts.sentinel?.hasOutsideText(trial.sourceSessionId))
      const autoPromote = cleanFinish && cleanSessions && ctx.parts.settings?.get('autoPromoteCleanLessons') === true
      trial.finish(cleanFinish ? trialAnswer : undefined, { autoPromote })
      ctx.parts.kernel.emit('agent:learned', { count: 1 })
    }
  }
}
