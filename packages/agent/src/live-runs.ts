/**
 * The runs of this process: which turn is next in which conversation, who follows it, and what happens to it when the
 * owner stops it, writes something new, or Nyx restarts.
 * @module @nyx-os/agent/live-runs
 */

import { randomUUID } from 'node:crypto'
import { isOwnerActor } from '@nyx-os/kernel'
import { explainLlmProblem } from '@nyx-os/llm'
import type { PendingImApproval } from '@nyx-os/sentinel'
import { resolveAudience } from './audience.ts'
import type { AgentParts } from './parts.ts'
import { RunHub, type RunRecord, type RunStatus, type RunStreamEvent, type StoredRun } from './runs.ts'
import type { AgentSessionStore, StoredMessageRecord } from './session-store.ts'
import { withoutSources } from './sources.ts'
import { WorkClock } from './turn/clock.ts'
import type { Resumed, TurnContext } from './turn/turn.ts'
import { TookTooLongError, storable, type AgentChatEvent, type AgentChatRequest, type AgentChatResult, type FinishedAnswer, type OpenRun, type StoredRequest } from './types.ts'

export interface LiveRun {
  readonly id: string
  readonly parentId: string
  /** The run that waits for this one, also when the owner sees both as separate. */
  readonly waitedForBy: string
  readonly sessionId: string
  readonly durable: boolean
  readonly controller: AbortController
  /** What the owner was asked and hasn't answered. */
  readonly questions: Set<string>
  /** The questions on which this run waits, its helpers' included, with what to call when they are answered. */
  readonly waits: Map<string, () => void>
  /** The owner's message, shown while the run still waits for its turn. */
  readonly message: string
  /** Counts from the moment in which its turn comes. */
  clock: WorkClock
  /** So long may it work. A helper never gets more than is left of the work that it is for. */
  workLimitMs: number
  /** Everything up to this message is in the conversation. What follows comes from the run's stream. */
  baseMessageId: number | undefined
  status: RunStatus
  /** The owner deleted the conversation, so nothing of this run may be written down any more. */
  isForgotten?: boolean
}

const MAX_RESUMES = 3
const RESUME_WITHIN_MS = 25 * 3_600_000
const DEFAULT_WORK_MS = 2 * 3_600_000

export type RunTurn = (ctx: TurnContext, run: LiveRun, req: AgentChatRequest, resumed?: Resumed) => Promise<AgentChatResult>

export class LiveRuns implements TurnContext {
  readonly parts: AgentParts
  private readonly runTurn: RunTurn
  private readonly runs = new Map<string, LiveRun>()
  /** The end of the line in each conversation. */
  private readonly lines = new Map<string, Promise<unknown>>()
  private readonly hub = new RunHub<AgentChatEvent>()

  constructor(parts: AgentParts, runTurn: RunTurn) {
    this.parts = parts
    this.runTurn = runTurn
  }

  get count(): number {
    return this.runs.size
  }

  /** A turn is open or waits in this conversation. */
  isBusy(sessionId: string): boolean {
    return this.lines.has(sessionId)
  }

  /** Until every run has written down where it is. */
  async settled(): Promise<void> {
    await Promise.allSettled(this.lines.values())
  }

  /** The runs of a conversation that haven't ended, in the order in which they will be answered. */
  open(sessionId: string): OpenRun[] {
    return this.of(sessionId).map(run => ({
      runId: run.id,
      status: run.status,
      message: run.message,
      ...(run.baseMessageId === undefined ? {} : { baseMessageId: run.baseMessageId }),
    }))
  }

  private of(sessionId: string): LiveRun[] {
    return [...this.runs.values()].filter(run => run.sessionId === sessionId)
  }

  /** Stop everything that runs or waits in a conversation. */
  stopSession(sessionId: string): boolean {
    const runs = this.of(sessionId)
    for (const run of runs) run.controller.abort(new Error('Stopped by the owner.'))
    return runs.length > 0
  }

  stop(runId: string): boolean {
    const run = this.runs.get(runId)
    run?.controller.abort(new Error('Stopped by the owner.'))
    return run !== undefined
  }

  stopAll(): number {
    const count = this.runs.size
    for (const run of this.runs.values()) run.controller.abort(new Error('Nyx is shutting down.'))
    return count
  }

  /** The owner deletes this conversation, so nothing more may be written into it. */
  forgetSession(sessionId: string): void {
    for (const run of this.of(sessionId)) run.isForgotten = true
    this.stopSession(sessionId)
    this.parts.runs.forgetSession(sessionId)
  }

  /**
   * Listen to a run from any point, also when another device started it.
   * Returns `undefined` when its events are gone. Its messages are in the conversation then.
   */
  follow(runId: string, afterSeq: number, listener: (item: RunStreamEvent<AgentChatEvent>) => void, onEnd: () => void): (() => void) | undefined {
    return this.hub.follow(runId, afterSeq, listener, onEnd)
  }

  publish(run: LiveRun, req: AgentChatRequest, event: AgentChatEvent): void {
    this.hub.publish(run.id, event)
    req.onEvent?.(event)
  }

  keep(run: LiveRun, message: Parameters<AgentSessionStore['appendMessage']>[1]): StoredMessageRecord {
    if (run.isForgotten === true) throw new Error('The owner deleted this conversation.')
    return this.parts.store.appendMessage(run.sessionId, message)
  }

  private setStatus(run: LiveRun, status: RunStatus, error: string = ''): void {
    if (run.status === status) return
    run.status = status
    this.parts.runs.setStatus(run.id, status, error)
    if (status !== 'done' && status !== 'failed' && status !== 'stopped') this.hub.publish(run.id, { type: 'status', status })
    this.announce(run.id)
  }

  private announce(runId: string): void {
    const run = this.parts.runs.get(runId)
    if (run !== undefined) this.parts.kernel.emit<RunRecord>('agent:run', run)
  }

  /** The run that the owner sees, for a run that may be a helper's. */
  private rootOf(run: LiveRun): LiveRun {
    let root = run
    for (let parent = this.runs.get(root.parentId); parent !== undefined; parent = this.runs.get(root.parentId)) root = parent
    return root
  }

  /** This run, and all that wait for it. */
  private lineOf(run: LiveRun): LiveRun[] {
    const line = [run]
    for (let next = this.runs.get(run.waitedForBy); next !== undefined && !line.includes(next); next = this.runs.get(next.waitedForBy)) line.push(next)
    return line
  }

  noteQuestion(question: PendingImApproval): void {
    const run = this.runs.get(question.runId ?? '')
      ?? [...this.runs.values()].find(item => item.sessionId === question.sessionId && item.status === 'running')
    if (run === undefined) return
    for (const target of this.lineOf(run)) if (!target.waits.has(question.code)) target.waits.set(question.code, target.clock.wait())
    for (const target of new Set([run, this.rootOf(run)])) {
      target.questions.add(question.code)
      this.setStatus(target, 'waiting')
      this.hub.publish(target.id, { type: 'approval', approval: question })
    }
  }

  noteAnswer(answer: { readonly code: string, readonly status: string }): void {
    for (const run of this.runs.values()) {
      run.waits.get(answer.code)?.()
      run.waits.delete(answer.code)
      if (!run.questions.delete(answer.code)) continue
      this.hub.publish(run.id, { type: 'approval-resolved', code: answer.code, status: answer.status })
      if (run.questions.size === 0 && run.status === 'waiting') this.setStatus(run, 'running')
    }
  }

  /**
   * Start a turn without waiting for it. One conversation has one turn at a time, so a second message waits for the
   * first one's answer. Only when the first turn waits for an approval, the owner's new message takes its place.
   */
  start(req: AgentChatRequest): { readonly runId: string, readonly sessionId: string, readonly result: Promise<AgentChatResult> | undefined } {
    const { runs, store, teammates } = this.parts
    const known = req.clientKey === undefined ? undefined : runs.byClientKey(req.clientKey)
    if (known !== undefined) return { runId: known.id, sessionId: known.sessionId, result: undefined }

    const helper = req.teammateId === undefined ? undefined : teammates.get(req.teammateId)
    const session = store.ensureSession({
      ...(req.sessionId === undefined ? {} : { id: req.sessionId }),
      title: req.message.slice(0, 60),
      role: req.role ?? helper?.role ?? 'coordinator',
      ...(req.routeOverride === undefined ? {} : { routeOverride: req.routeOverride }),
      ...(req.audience === undefined ? {} : { audience: req.audience }),
    })
    const audience = resolveAudience(session.id, session.audience, req.audience ?? 'private')
    const actor = req.actor ?? (helper === undefined ? 'owner' : `teammate:${helper.id}`)
    if (isOwnerActor(actor)) {
      for (const run of this.of(session.id)) if (run.status === 'waiting') run.controller.abort(new Error('The owner wrote something new instead.'))
    }
    const full = { ...req, sessionId: session.id, actor, audience }
    const run = newRun({ id: `run_${randomUUID()}`, parentId: req.parentRunId ?? '', waitedForBy: req.forRunId ?? req.parentRunId ?? '', sessionId: session.id, durable: req.durable === true, message: req.message })
    runs.add({
      id: run.id,
      ...(req.clientKey === undefined ? {} : { clientKey: req.clientKey }),
      parentId: run.parentId,
      sessionId: session.id,
      actor,
      title: req.message,
      requestJson: JSON.stringify(storable(full, { withFiles: true })),
      durable: run.durable,
      now: Date.now(),
    })
    return { runId: run.id, sessionId: session.id, result: this.enqueue(run, full) }
  }

  private enqueue(run: LiveRun, req: AgentChatRequest, resumed?: Resumed): Promise<AgentChatResult> {
    this.runs.set(run.id, run)
    this.hub.open(run.id, resumed?.round)
    // A device that was reading along drops the half answer it has and reads again.
    if (resumed !== undefined) this.hub.publish(run.id, { type: 'resumed' })
    this.announce(run.id)
    const onOutsideAbort = (): void => { run.controller.abort(req.signal?.reason) }
    if (req.signal?.aborted === true) onOutsideAbort()
    else req.signal?.addEventListener('abort', onOutsideAbort, { once: true })

    const before = this.lines.get(run.sessionId) ?? Promise.resolve()
    const result = before.then(() => this.execute(run, req, resumed)).then((done) => {
      this.setStatus(run, 'done')
      if (run.parentId === '') {
        this.parts.kernel.emit<FinishedAnswer>('agent:answer', { runId: run.id, sessionId: run.sessionId, actor: req.actor ?? 'owner', text: withoutSources(done.text), watched: this.hub.isWatched(run.id) })
      }
      this.publish(run, req, { type: 'done', sessionId: run.sessionId, text: done.text, routeUsed: done.routeUsed, steps: done.steps })
      return done
    }, (reason: unknown) => {
      // Whatever broke off when the time was over, that is why.
      const error: unknown = run.controller.signal.reason instanceof TookTooLongError ? run.controller.signal.reason : reason
      const problem = explainLlmProblem(error)
      const message = problem?.words ?? (error instanceof Error ? error.message : String(error))
      const { isStopping } = this.parts
      const status: RunStatus = !run.controller.signal.aborted || error instanceof TookTooLongError ? 'failed' : isStopping ? 'interrupted' : 'stopped'
      // A lasting run keeps its open status while Nyx shuts down, and goes on at the next start.
      if (!(isStopping && run.durable)) this.setStatus(run, status, message)
      this.publish(run, req, { type: 'failed', status, error: message })
      // Who waits for the answer, like a chat app, gets the plain words too.
      throw problem === undefined ? error : new Error(message, { cause: error })
    }).finally(() => {
      req.signal?.removeEventListener('abort', onOutsideAbort)
      this.runs.delete(run.id)
      this.hub.end(run.id)
    })
    const end = result.then(() => undefined, () => undefined)
    this.lines.set(run.sessionId, end)
    void end.then(() => { if (this.lines.get(run.sessionId) === end) this.lines.delete(run.sessionId) })
    return result
  }

  private async execute(run: LiveRun, req: AgentChatRequest, resumed: Resumed | undefined): Promise<AgentChatResult> {
    const { signal } = run.controller
    if (signal.aborted) {
      // Stopped before its turn came. Keep the owner's words in the conversation all the same.
      if (!this.parts.isStopping && resumed?.messageSaved !== true) this.keep(run, { role: 'user', content: req.message })
      signal.throwIfAborted()
    }
    run.clock = new WorkClock()
    const waiting = this.runs.get(run.waitedForBy)
    const own = this.parts.options.maxWorkMs ?? DEFAULT_WORK_MS
    run.workLimitMs = waiting === undefined ? own : Math.max(0, Math.min(own, waiting.workLimitMs - waiting.clock.workedMs))
    this.setStatus(run, 'running')
    return this.runTurn(this, run, req, resumed)
  }

  /**
   * Go on with the turns that a restart cut off. Call it once, after everything is connected, and only in the
   * program that serves the owner.
   */
  resumeInterrupted(now: number = Date.now()): number {
    const { runs } = this.parts
    let resumed = 0
    for (const stored of runs.listInterrupted()) {
      if (this.runs.has(stored.id)) continue
      if (!stored.durable || now - stored.updatedAt > RESUME_WITHIN_MS) {
        runs.setStatus(stored.id, 'interrupted', 'Nyx restarted before this was finished.')
        continue
      }
      if (stored.resumes >= MAX_RESUMES) {
        runs.setStatus(stored.id, 'failed', 'Nyx restarted several times during this, so she stopped trying.')
        continue
      }
      this.resume(stored)
      resumed += 1
    }
    return resumed
  }

  private resume(stored: StoredRun): void {
    const { kernel, runs, store } = this.parts
    runs.noteResume(stored.id)
    const { allowedTools, ...request } = JSON.parse(stored.requestJson) as StoredRequest
    const run = newRun({ id: stored.id, parentId: stored.parentId, waitedForBy: '', sessionId: stored.sessionId, durable: true, message: request.message })
    run.baseMessageId = stored.messageSaved ? store.listMessages(stored.sessionId, 1)[0]?.id : undefined
    void this.enqueue(run, {
      ...request,
      ...(allowedTools === undefined ? {} : { allowedTools: new Set(allowedTools) }),
    }, { messageSaved: stored.messageSaved, round: stored.resumes + 1 }).then((done) => {
      // Whoever waited for this answer before the restart is gone, so the channels deliver it themselves.
      kernel.emit('agent:resumed-answer', { sessionId: done.sessionId, actor: stored.actor, title: stored.title, text: done.text })
    }, () => undefined)
  }
}

const newRun = (about: Pick<LiveRun, 'id' | 'parentId' | 'waitedForBy' | 'sessionId' | 'durable' | 'message'>): LiveRun => ({
  ...about,
  controller: new AbortController(),
  questions: new Set(),
  waits: new Map(),
  clock: new WorkClock(),
  workLimitMs: 0,
  baseMessageId: undefined,
  status: 'queued',
})
