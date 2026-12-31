/**
 * The fourth phase of a turn: write down what the model answered, run the tools that it asked for, and decide whether
 * there is another step.
 * @module @nyx-os/agent/turn/finish
 */

import { toolToJsonSchema, type NyxTool } from '@nyx-os/kernel'
import { LlmAnswerError, type LlmAttachment, type LlmToolCall } from '@nyx-os/llm'
import { howItWorks } from '../tool-router.ts'
import { GOES_ON, letGo, openBeside, stepName, waitForSteps } from './beside.ts'
import { recallSources, sourcesOf } from './remembered.ts'
import { filesOf } from './files.ts'
import { withoutRepeats } from './guards.ts'
import { startCacheKeepalive } from './keepalive.ts'
import type { Answer, OpenStep, StepOutcome, Turn, TurnContext } from './turn.ts'

/** How the providers say that an answer reached the longest length, or that a model doesn't want to give one. */
const CUT_SHORT = /^(?:length|max_tokens|model_context_window_exceeded)$/i
const DECLINED = /^(?:refusal|content_filter|safety|prohibited_content|blocklist|recitation|spii|other)$/i
const CUT_SHORT_NOTE = '\n\n*This is as long as one answer can be. Say "go on" for the rest.*'
const REPEATED_NOTE = '\n\n*I began to repeat myself without end, so I stopped here.*'
const NOTHING_SAID = 'I have to stop here for now. Say "go on", and I continue where I left off.'
const RESTARTED_DURING_STEP = 'Nyx restarted while this step was running. It may or may not have finished, and it was not started again. Check the result before you try it once more.'
const NOT_APPROVED = 'The owner did not approve this step, so it did not run.'
/** So often in a row an answer may be lost. The same question again usually brings one. */
const LOST_ANSWERS_MAX = 2
const RUNAWAYS_MAX = 3

/** @returns whether the answer is complete. */
export async function finishStep(ctx: TurnContext, turn: Turn, answer: Answer): Promise<boolean> {
  const { run, session } = turn
  const { parts } = ctx
  if (isLost(ctx, turn, answer)) return false

  let { text } = answer
  const add = (words: string): void => {
    ctx.publish(run, turn.req, { type: 'text-delta', delta: words })
    text += words
  }
  const isLast = turn.lastStepNote !== undefined
  const calls = isLast ? [] : answer.calls
  const incomplete = CUT_SHORT.test(answer.stopReason)
  if (turn.mission && !calls.length && !isLast && !run.beside.size && !ctx.hasPassed(run)) {
    if (incomplete && !answer.wasStuck && text.trim() && !turn.partial?.endsWith(text)) {
      turn.partial=(turn.partial ?? '')+text
      if (!answer.held) turn.partialShown=(turn.partialShown ?? 0)+text.length
      parts.runs.addStep(run.id,0)
      return false
    }
    text=(turn.partial ?? '')+text
  }
  if (!calls.length && turn.mission && !run.beside.size && !ctx.hasPassed(run)) {
    const accepted = await turn.mission.accept(turn,{...answer,text},incomplete)
    if (!accepted) {
      parts.runs.addStep(run.id,0)
      return false
    }
  }
  // A short reply can start streaming before its continuation enters review.
  // Only publish the portion of the joined text that wasn't streamed already.
  const delta = !calls.length && turn.partial && text.startsWith(turn.partial) ? text.slice(turn.partialShown ?? 0) : text
  if (!calls.length) {
    delete turn.partial
    delete turn.partialShown
  }
  if (answer.held && delta) ctx.publish(run,turn.req,{type:'text-delta',delta})
  if (turn.mission && calls.length===0) {
    const status = turn.mission.notice()
    if (status) add(status)
  }
  turn.saidNothing = isLast && text.trim() === ''
  if (answer.wasStuck === 'text') text = withoutRepeats(text)
  if (answer.wasStuck === 'text' || (answer.wasStuck === 'thinking' && calls.length === 0)) add(REPEATED_NOTE)
  // Nobody should take half an answer for a whole one.
  else if (answer.calls.length === 0 && CUT_SHORT.test(answer.stopReason)) add(CUT_SHORT_NOTE)
  else if (turn.saidNothing) add(NOTHING_SAID)

  // Whoever reads the answer later, in the app or in Telegram, finds the page behind each claim.
  const shown = turn.req.spoken === true ? text : parts.sources.link(session.id, text)
  turn.text = shown
  // A thought that went round in circles is worth nothing, and reading it again could start the next one.
  const thinking = answer.wasStuck === 'thinking' ? '' : answer.thinking
  turn.thinking += thinking
  // Another chat can find her answer later, and an address in it isn't one that somebody gave her.
  parts.sentinel?.noteHerWords(session.id, text)
  const saved = ctx.keep(run, {
    role: 'assistant',
    content: shown,
    contextRefs: turn.reading.sent, sourceKinds: turn.reading.sentKinds,
    ...(thinking === '' ? {} : { thinking }),
    ...(calls.length > 0 ? { toolCalls: calls } : {}),
    ...(answer.providerParts === undefined ? {} : { providerParts: answer.providerParts }),
    routeUsed: turn.routeUsed,
  })
  if (turn.reading.trial) {
    turn.reading.trialAnswer = calls.length === 0 && !isLast && !answer.wasStuck && !CUT_SHORT.test(answer.stopReason)
      && !DECLINED.test(answer.stopReason) && answer.text.trim() ? saved.id : undefined
  }
  parts.runs.addStep(run.id, calls.length)
  if (calls.length === 0 || parts.tools === undefined) return true
  await runSteps(ctx, turn, calls.map((call, index) => startStep(ctx, turn, call, `${saved.id}:${index}`)))
  return turn.steps >= turn.maxSteps
}

/** An answer with nothing in it, or one in which the model was stuck. The model gets the same question again, a few times at most. */
function isLost(ctx: TurnContext, turn: Turn, { text, calls, stopReason, wasStuck }: Answer): boolean {
  const isEmpty = calls.length === 0 && text.trim() === ''
  if (isEmpty && wasStuck === undefined && DECLINED.test(stopReason)) throw new LlmAnswerError('declined', 'The AI model declined to answer this. Say it in other words, or choose another model in Settings, under AI model.')
  // Her last answer is what the owner reads of all the work. One without words, such as another call, gets one more try.
  if (turn.lastStepNote !== undefined && text.trim() === '' && turn.lostAnswers === 0) {
    turn.lostAnswers += 1
    turn.steps -= 1
    return true
  }
  // After that she says without the model that the work goes on later.
  if (turn.lastStepNote !== undefined || (!isEmpty && wasStuck !== 'call')) {
    turn.lostAnswers = 0
    return false
  }
  turn.lostAnswers += 1
  if (wasStuck === 'call') {
    // The call itself says to her why it was stopped, so the step counts and is written down.
    if (turn.lostAnswers < RUNAWAYS_MAX) return false
    // The owner has read these words, so they stay.
    if (text.trim() !== '') ctx.keep(turn.run, { role: 'assistant', content: text, contextRefs: turn.reading.sent, sourceKinds: turn.reading.sentKinds, routeUsed: turn.routeUsed })
    throw new LlmAnswerError('stuck', `The AI model repeated the same piece of text without end, ${RUNAWAYS_MAX} times in a row, so I stopped. Try again, or choose another model in Settings, under AI model.`)
  }
  if (turn.lostAnswers >= LOST_ANSWERS_MAX) {
    throw wasStuck === 'thinking'
      ? new LlmAnswerError('stuck', 'The AI model went round in circles while it was thinking, twice in a row, so I stopped. Try again, or choose another model in Settings, under AI model.')
      : new LlmAnswerError('empty', 'The AI model sent an empty answer twice. Try again, or choose another model in Settings, under AI model.')
  }
  // Nothing happened in this step, so it doesn't count.
  turn.steps -= 1
  return true
}

function keepResult(ctx: TurnContext, turn: Turn, call: LlmToolCall, output: string, files: readonly LlmAttachment[] = [], failure?: 'blocked' | 'failed'): void {
  if (!output.startsWith(GOES_ON)) turn.mission?.record(call.name,output,failure,call.arguments)
  if (failure) turn.reading.trialFailed = true
  const extra = recallSources(ctx.parts, call.name, output)
  const contextRefs = extra.length === 0 ? turn.reading.sent : sourcesOf([{ contextRefs: turn.reading.sent }, { contextRefs: extra }])
  ctx.keep(turn.run, { role: 'tool', toolCallId: call.id, toolName: call.name, content: output, contextRefs, ...(turn.reader ? { helperId: turn.reader } : {}), ...(failure ? { toolFailure: failure } : {}), ...(files.length > 0 ? { attachments: files } : {}) })
}

/** She can know the name of a tool from an old conversation, without having seen how it works. A guess at that doesn't run. */
function explainUnseen({ tools, foundTools }: TurnContext['parts'], { session, shownTools, allowedTools }: Turn, { name, arguments: args }: LlmToolCall): string | undefined {
  const tool = tools?.list().find(item => item.name === name)
  if (tool === undefined || shownTools === undefined || shownTools.has(name) || allowedTools?.has(name) === false) return undefined
  foundTools.add(session.id, [tool.behind ?? name])
  // Behind another one, it is a name from before. It still means the same step.
  return tool.behind === undefined ? howItWorks(toolToJsonSchema(tool as NyxTool<never, unknown>), args) : undefined
}

const runSteps = async (ctx: TurnContext, turn: Turn, steps: readonly OpenStep[]): Promise<void> => {
  const stopKeepalive = startCacheKeepalive(ctx.parts, turn)
  try {
    await waitForSteps(ctx, turn, steps, (step, words) => {
      ctx.publish(turn.run, turn.req, { type: 'tool-end', call: step.call, ...(turn.req.actor === 'goal' ? { callId: step.callId } : {}), ok: true, goesOn: true, output: words })
      keepResult(ctx, turn, step.call, words)
    })
  } finally {
    stopKeepalive()
  }
}

/** `callId` stays the same after a restart, unlike the ids of some models, which repeat within a run. */
function startStep(ctx: TurnContext, turn: Turn, call: LlmToolCall, callId: string, known?: StepOutcome, readReceipt = false): OpenStep {
  const step: OpenStep = { id: stepName(callId), call, callId, controller: new AbortController(), done: Promise.resolve(), outcome: known, isOver: known !== undefined, isBeside: false }
  if (known !== undefined) return step
  const execute = () => runTool(ctx, turn, step, readReceipt)
  const invoked = turn.mission && (call.name === 'web_fetch' || call.name === 'web_search')
    ? turn.mission.fetchHealth.read(AbortSignal.any([turn.signal, step.controller.signal]), execute)
    : execute()
  step.done = invoked.then((outcome) => {
    step.outcome = outcome
    if (outcome === undefined || step.isBeside) return
    ctx.publish(turn.run, turn.req, { type: 'tool-end', call, ...(turn.req.actor === 'goal' ? { callId } : {}), ok: outcome.ok, ...(outcome.isBlocked ? { blocked: true } : {}), output: outcome.output })
    keepResult(ctx, turn, call, outcome.output, outcome.files, outcome.ok ? undefined : outcome.isBlocked ? 'blocked' : 'failed')
  }).catch((error: unknown) => {
    if (!step.isBeside) throw error
    step.outcome = { ok: false, isBlocked: false, output: error instanceof Error ? error.message : String(error), files: [] }
  }).finally(() => { step.isOver = true })
  return step
}

/** @returns nothing when the step goes on after a restart. */
async function runTool(ctx: TurnContext, turn: Turn, { call, callId, controller }: OpenStep, readReceipt: boolean): Promise<StepOutcome | undefined> {
  const { parts } = ctx
  const { run, req } = turn
  if (parts.tools === undefined) return undefined
  ctx.publish(run, req, { type: 'tool-start', call })
  const unseen = !readReceipt && call.argumentsError === undefined ? explainUnseen(parts, turn, call) : undefined
  const guard = turn.repeated
  if (run.waits.size && [...run.beside.values()].some(step => !step.isOver && step.call.name === call.name &&
    JSON.stringify(step.call.arguments) === JSON.stringify(call.arguments))) {
    return {ok:false, isBlocked:true, output:'Already pending. Wait for its result without repeating it. Continue independent work.', files:[]}
  }
  if (!readReceipt && call.argumentsError === undefined && guard.blocked(call.name, call.arguments)) {
    const output = 'This exact call was already blocked for this request. It was not retried. Respect that decision and continue with permitted work.'
    return { ok: false, isBlocked: true, output: output + guard.note(call.name, call.arguments, output, 'blocked'), files: [] }
  }
  if (call.name === 'web_fetch' && turn.mission?.fetchHealth.cooling()) {
    return { ok: false, isBlocked: false, output: 'Page transport temporarily unavailable across sites. No request sent. Use other authorized evidence and mark uncertainties.', files: [] }
  }
  const result = call.argumentsError !== undefined || unseen !== undefined
    ? { ok: false, output: unseen ?? `"${call.name}" did not run. ${call.argumentsError} Send the call again with complete arguments.` }
    : await parts.tools.invoke(readReceipt ? 'server_look' : call.name, readReceipt ? { what: 'changes' } : call.arguments, {
      ...(readReceipt ? { receiptFor: 'server_change' as const } : {}),
      sessionId: turn.session.id,
      actor: turn.actor,
      signal: AbortSignal.any([turn.signal, controller.signal]),
      runId: run.id,
      callId,
      durable: run.durable,
      ...(run.coordinator ? {workSession:run.coordinator.session} : {}),
      ...(run.worker ? {delegated:true} : {}),
      ...(run.worker && run.coordinator ? {consultNyx: async (question:string, signal?:AbortSignal) => {
        const reply = await run.coordinator!.advise(question,signal)
        signal?.throwIfAborted()
        if (reply.status === 'needs_owner') run.needsOwner = reply.answer
        return reply
      }} : {}),
      ...(ctx.mayWait(run) ? { mayWait: true } : {}),
      ...(turn.reader === undefined ? {} : { helperId: turn.reader }),
      ...(req.toolTarget === undefined ? {} : { toolTarget: req.toolTarget }),
      ...(turn.allowedTools === undefined ? {} : { allowedTools: turn.allowedTools }),
    })
  turn.mission?.pageResult(call.name, result)
  if (call.name === 'web_fetch') turn.mission?.fetchHealth.observe(call.arguments, result)
  // This step ends after the restart, so leave it open.
  if (parts.isStopping && run.durable) return undefined
  if (/^memory_(?:remember|supersede)$/.test(parts.tools.stepOf(call.name, call.arguments).name)) turn.hasRemembered = true
  if (call.name === 'memory_learn' && result.ok) turn.hasLearned = true
  // Inability to read the job does not establish that the original command failed.
  if (readReceipt) {
    const job = result.raw as { recovered?: boolean, state?: string } | undefined
    if (!result.ok || job?.recovered !== true || (job.state !== 'done' && job.state !== 'failed')) {
      return { ok: false, isBlocked: false, output: RESTARTED_DURING_STEP, files: [] }
    }
    return { ok: job.state === 'done', isBlocked: false, output: result.output, files: [] }
  }
  if (result.referred && run.worker) (run.notRun ??= new Set()).add(call.name)
  // Invoking the tool can succeed while the command or HTTP request failed.
  const raw = result.raw as { ok?: unknown, exitCode?: unknown } | null | undefined
  const ok = result.ok && !((call.name === 'bash_exec' || call.name === 'web_fetch') &&
    (raw?.ok === false || (call.name === 'bash_exec' && typeof raw?.exitCode === 'number' && raw.exitCode !== 0)))
  const output = result.output + guard.note(call.name, call.arguments, result.output, ok ? 'ok' : result.blocked ? 'blocked' : 'failed')
  return { ok, isBlocked: result.blocked === true, output, files: filesOf(result.raw) }
}

/**
 * After a restart: end the steps that were open. Only a step that is known not to have started may run now.
 * @returns whether the answer was complete already.
 */
export async function endOpenSteps(ctx: TurnContext, turn: Turn): Promise<boolean> {
  const { parts } = ctx
  const again = (call: LlmToolCall, callId: string): OpenStep => {
    const approval = parts.sentinel?.approvalForCall(turn.run.id, callId)
    const status = approval?.status
    // A signed server job may already have run. Only the read tool can run in its place.
    if (call.name === 'server_change' && approval?.toolName === call.name && approval.sessionId === turn.session.id &&
        (status === 'started' || status === 'finished') && turn.allowedTools?.has(call.name) !== false) {
      return startStep(ctx, turn, call, callId, undefined, true)
    }
    return startStep(ctx, turn, call, callId, status === 'pending' || status === 'approved' ? undefined
      : { ok: false, isBlocked: true, output: status === undefined || status === 'started' || status === 'finished' ? RESTARTED_DURING_STEP : NOT_APPROVED, files: [] })
  }
  for (const { call, callId } of openBeside(ctx, turn)) letGo(ctx, turn, again(call, callId))
  // What came of other work meanwhile is no answer.
  const tail = parts.store.listMessages(turn.session.id, 100).filter(message => message.fromWork === undefined)
  const lastAnswer = tail.findLastIndex(message => message.role === 'assistant')
  const lastQuestion = tail.findLastIndex(message => message.role === 'user')
  const answer = lastAnswer > lastQuestion ? tail[lastAnswer] : undefined
  if (answer === undefined) return false
  if (answer.toolCalls.length === 0) {
    turn.text = answer.content
    turn.thinking = answer.thinking
    return true
  }
  const finished = new Set(tail.slice(lastAnswer + 1).map(message => message.toolCallId))
  const steps = answer.toolCalls.flatMap((call, index) => finished.has(call.id) ? [] : [again(call, `${answer.id}:${index}`)])
  for (const { call, callId, outcome } of steps) if (outcome !== undefined) {
    ctx.publish(turn.run, turn.req, { type: 'tool-start', call })
    ctx.publish(turn.run, turn.req, { type: 'tool-end', call, ...(turn.req.actor === 'goal' ? { callId } : {}), ok: false, blocked: true, output: outcome.output })
    keepResult(ctx, turn, call, outcome.output, [], 'blocked')
  }
  await runSteps(ctx, turn, steps)
  return false
}
