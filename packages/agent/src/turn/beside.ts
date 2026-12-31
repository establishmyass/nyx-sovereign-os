/**
 * What happens in a turn while the owner goes on writing. A step that takes long, or that waits for their yes, holds up
 * nobody: once they write something, she reads that first, and the step goes on beside the conversation. What became of
 * it comes as a step of its own, so that no call is ever without its result.
 * @module @nyx-os/agent/turn/beside
 */

import { recallSources, sourcesOf } from './remembered.ts'
import type { AgentChatRequest } from '../types.ts'
import { bringTools, saveMessage } from './prepare.ts'
import type { OpenStep, Turn, TurnContext } from './turn.ts'

const LET_GO_AFTER_MS = 5000
/** With a question open, nobody knows how long it takes. The steps beside it only get a moment to end. */
const LET_GO_SOON_MS = 200
export const GOES_ON = '[Not done yet]'
const STEP_TOOL = 'step_change'

/** The names of a step that goes on, and of the one that brings what became of it. `callId` is "message:place". */
export const stepName = (callId: string): string => `step_${callId.replace(':', '_')}`
const laterName = (callId: string): string => `later_${callId.replace(':', '_')}`

/** Wait for the steps, unless the owner writes something. */
export async function waitForSteps(ctx: TurnContext, turn: Turn, steps: readonly OpenStep[], keep: (step: OpenStep, words: string) => void): Promise<void> {
  const { run } = turn
  const all = Promise.all(steps.map(({ done }) => done))
  // A second active objective need not wait for a decision about the first.
  // A single objective sleeps without spending tokens on speculative polling.
  const independent = !!turn.mission && run.heard.length > 0 && !run.beside.size
  const pending = Promise.withResolvers<'approval'>()
  const unsubscribe = independent ? ctx.parts.kernel.on<{ runId?: string }>('sentinel:approval-requested', event => {
    if (event.runId === run.id) pending.resolve('approval')
  }) : undefined
  if (independent && run.waits.size) pending.resolve('approval')
  const workOrMessage = Promise.race([all.then(() => 'done' as const), ctx.written(run).then(() => 'written' as const)])
  let event = await Promise.race([workOrMessage, pending.promise]).finally(unsubscribe)
  if (event === 'done') return
  const patience = run.waits.size > 0 ? LET_GO_SOON_MS : ctx.parts.options.letGoAfterMs ?? LET_GO_AFTER_MS
  await Promise.race([all, new Promise(resolve => setTimeout(resolve, patience).unref())])
  if (event === 'approval' && !run.waits.size) {
    event = await workOrMessage
    if (event === 'done') return
  }
  for (const step of steps) {
    if (step.isOver) continue
    letGo(ctx, turn, step)
    if (event === 'approval') {
      turn.parkedOwners = run.heard.length
      keep(step, GOES_ON + ' Approval pending in this batch. Step ' + step.id +
        ' will report its result automatically. Do not retry, poll, or seek alternate permission. Continue only independent work. When nothing else can proceed give a short status and wait.')
      continue
    }
    keep(step, `${GOES_ON} ${run.waits.size > 0 ? 'This step waits for the owner\'s yes, and goes on by itself after it' : 'This step goes on by itself'}, because the owner wrote something meanwhile. Read that first. What becomes of the step comes to you as soon as it is there, so don't start it again. Its id is ${step.id}. With ${STEP_TOOL} you see how far it is, pass on what the owner adds, or take it back when they don't want it any more.`)
  }
}

/** From here on nobody waits for this step in its place. */
export function letGo({ parts }: TurnContext, { run, session }: Turn, step: OpenStep): void {
  step.isBeside = true
  run.beside.set(step.id, step)
  parts.foundTools.add(session.id, [STEP_TOOL])
}

/** Until one of the steps beside is over, or there is something to read. */
export async function somethingNew(ctx: TurnContext, { run, signal }: Turn): Promise<void> {
  let stop = (): void => undefined
  const stopped = new Promise<void>((resolve) => { stop = resolve })
  signal.addEventListener('abort', stop, { once: true })
  await Promise.race([stopped, ctx.written(run), ...[...run.beside.values()].map(({ done }) => done)])
  signal.removeEventListener('abort', stop)
  signal.throwIfAborted()
}

/** Write what became of the steps that are over now. */
function bringResults(ctx: TurnContext, turn: Turn): void {
  const { run, req } = turn
  for (const step of run.beside.values()) {
    if (!step.isOver) continue
    run.beside.delete(step.id)
    const { outcome } = step
    if (outcome === undefined) continue
    if (!outcome.ok) turn.reading.trialFailed = true
    const call = { ...step.call, id: laterName(step.callId) }
    const source = ctx.parts.store.getMessage(Number(step.callId.split(':')[0]))
    const contextRefs = sourcesOf([source ?? {}, { contextRefs: recallSources(ctx.parts, call.name, outcome.output) }])
    ctx.keep(run, { role: 'assistant', content: '', toolCalls: [call], contextRefs, sourceKinds: source?.sourceKinds, routeUsed: turn.routeUsed })
    turn.mission?.record(call.name,outcome.output,outcome.ok ? undefined : outcome.isBlocked ? 'blocked' : 'failed',call.arguments)
    ctx.publish(run, req, { type: 'tool-start', call })
    ctx.keep(run, { role: 'tool', toolCallId: call.id, toolName: call.name, content: outcome.output, contextRefs, ...(turn.reader ? { helperId: turn.reader } : {}), ...(outcome.ok ? {} : { toolFailure: outcome.isBlocked ? 'blocked' : 'failed' }), ...(outcome.files.length > 0 ? { attachments: outcome.files } : {}) })
    ctx.publish(run, req, { type: 'tool-end', call, ok: outcome.ok, ...(outcome.isBlocked ? { blocked: true } : {}), output: outcome.output })
  }
}

/**
 * Between two steps: what became of the ones that went on beside, and what was said meanwhile.
 * @returns whether there is anything new.
 */
export function hear(ctx: TurnContext, turn: Turn): boolean {
  const { parts } = ctx
  const { run, req, session, helper, reader, route } = turn
  const wasOpen = run.beside.size
  bringResults(ctx, turn)
  const { owners, passed } = ctx.takeUp(run)
  if (owners.length || passed.length) {
    delete turn.partial
    delete turn.partialShown
  }
  // A new instruction is not the task the owner authorized.
  if (owners.length || passed.length) turn.reading.trial?.finish()
  for (const { text, read } of passed) {
    ctx.keep(run, { role: 'user', content: `[While you work on this, the owner adds]\n${text}` })
    read?.()
  }
  for (const other of owners) {
    // From now on she works for the owner, also when a plan began this turn.
    turn.actor = other.req.actor ?? turn.actor
    turn.isOwners = true
    turn.asked.push(other.req)
    const { content } = saveMessage(ctx, { run: other, req: other.req, session, helper, reader, isOwners: true, route: route.route, about: aboutMessage(req, other.req), partOf: run.id })
    bringTools(parts, session.id, content, '')
    ctx.publish(run, req, { type: 'owner-wrote', runId: other.id, message: other.req.message, files: (other.req.attachments ?? []).map(file => 'filename' in file && file.filename !== undefined ? file.filename : file.kind) })
  }
  if (!run.beside.size) delete turn.parkedOwners
  return owners.length > 0 || passed.length > 0 || run.beside.size < wasOpen
}

/** What she should know about a message that came in the middle of her work. */
function aboutMessage(req: AgentChatRequest, { spoken }: AgentChatRequest): string[] {
  return [
    '- [At work] They wrote this while you were at work. Take it up and go on with the rest, unless they want something else now.',
    ...(req.actor === 'scheduler' ? ['- [At work] You were busy with a plan. Answer them in any case, also when the plan itself has nothing to tell.'] : []),
    ...(spoken === true && req.spoken !== true ? ['- [At work] They said this in a voice call and hear your answer, so keep it to a few plain sentences.'] : []),
  ]
}

/** The turn broke off. What was open ends with it, and says so, so that nobody waits for it later. */
export async function endBeside(ctx: TurnContext, turn: Turn): Promise<void> {
  const { run } = turn
  if (run.beside.size === 0 || ctx.parts.isStopping || run.isForgotten === true) return
  for (const step of run.beside.values()) step.controller.abort(turn.signal.reason ?? new Error('The answer broke off.'))
  await Promise.race([Promise.allSettled([...run.beside.values()].map(({ done }) => done)), new Promise(resolve => setTimeout(resolve, LET_GO_SOON_MS).unref())])
  for (const step of run.beside.values()) {
    step.outcome ??= { ok: false, isBlocked: true, output: 'This step was stopped before it was done.', files: [] }
    step.isOver = true
  }
  try { bringResults(ctx, turn) } catch { /* The conversation is gone. */ }
}

/** After a restart: the steps of this run that went on beside, and of which nobody knows the end yet. */
export function openBeside({ parts }: TurnContext, { run, session }: Turn): { readonly call: OpenStep['call'], readonly callId: string }[] {
  const since = parts.runs.get(run.id)?.createdAt ?? 0
  const rows = parts.store.listMessages(session.id, 300).filter(({ createdAt }) => createdAt >= since)
  const known = new Set(rows.flatMap(({ toolCallId }) => toolCallId ?? []))
  return rows.flatMap((row, at) => row.role !== 'assistant' ? [] : row.toolCalls.flatMap((call, index) => {
    const callId = `${row.id}:${index}`
    const result = rows.slice(at + 1).find(({ toolCallId }) => toolCallId === call.id)
    return result?.content.startsWith(GOES_ON) === true && !known.has(laterName(callId)) ? [{ call, callId }] : []
  }))
}
