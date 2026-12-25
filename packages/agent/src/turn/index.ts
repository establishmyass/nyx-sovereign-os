/**
 * One turn from the message to the complete answer. See `turn.ts` for what the phases are.
 * @module @nyx-os/agent/turn
 */

import type { LiveRun } from '../live-runs.ts'
import type { AgentChatRequest, AgentChatResult } from '../types.ts'
import { followUp } from './after.ts'
import { endOpenSteps, finishStep } from './finish.ts'
import { prepare } from './prepare.ts'
import { buildRequest, workLimit } from './request.ts'
import { streamAnswer } from './stream.ts'
import { resultOf, type Resumed, type TurnContext } from './turn.ts'

export type { Resumed, TurnContext } from './turn.ts'

/** The last step gets this long to say where the work stands. */
const LAST_WORDS_MS = 10 * 60_000

export async function runTurn(ctx: TurnContext, run: LiveRun, req: AgentChatRequest, resumed?: Resumed): Promise<AgentChatResult> {
  const turn = prepare(ctx, run, req, resumed)
  const callOff = run.clock.after(workLimit(ctx.parts) + LAST_WORDS_MS, () => { run.controller.abort(new Error('This took longer than one answer may take, so it was stopped. What was done until then stays done.')) })
  try {
    if (resumed?.messageSaved === true) {
      const done = await endOpenSteps(ctx, turn)
      if (done !== undefined) return done
    }
    let isComplete = false
    while (!isComplete) {
      const request = await buildRequest(ctx.parts, turn)
      const answer = await streamAnswer(ctx, turn, request)
      isComplete = await finishStep(ctx, turn, answer)
    }
    followUp(ctx.parts, turn)
    return resultOf(turn)
  } finally {
    callOff()
  }
}
