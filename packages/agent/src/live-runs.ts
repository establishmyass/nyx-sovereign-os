/**
 * The runs of this process: which turn is next in which conversation, who follows it, and what happens to it when the
 * owner stops it, writes something new, or Nyx restarts.
 *
 * What the owner writes while a turn is at work begins a run of its own, as always. The turn at work takes it up before
 * its next request to the model, and answers it with the rest. Only when it comes to its end first, that run has a turn.
 * @module @nyx-os/agent/live-runs
 */

import type { Coordinator } from './turn/coordinator.ts'
import { scopedWork, workReferences } from './turn/remembered.ts'
import { randomUUID } from 'node:crypto'
import { MACHINE_CHATS, helperOfChat, isOwnerActor } from '@nyx-os/kernel'
import { explainLlmProblem } from '@nyx-os/llm'
import type { PendingImApproval } from '@nyx-os/sentinel'
import { resolveAudience } from './audience.ts'
import type { AgentParts } from './parts.ts'
import { RunHub, type RunRecord, type RunStatus, type RunStreamEvent, type StoredRun } from './runs.ts'
import type { AgentSessionStore, OpenNews, StoredMessageRecord } from './session-store.ts'
import { withoutSources } from './sources.ts'
import { namedIn } from './teammates.ts'
import { WorkClock } from './turn/clock.ts'
import type { OpenStep, Resumed, TurnContext, Words } from './turn/turn.ts'
import { requestDigest } from './receipt.ts'
import { TookTooLongError, storable, type AgentChatEvent, type AgentChatRequest, type AgentChatResult, type FinishedAnswer, type OpenRun, type StoredRequest } from './types.ts'

interface Answer {
  readonly promise: Promise<AgentChatResult>
  readonly resolve: (result: AgentChatResult) => void
  readonly reject: (error: unknown) => void
}

export interface LiveRun {
  readonly id: string
  readonly parentId: string
  /** The run that waits for this one, also when the owner sees both as separate. */
  readonly waitedForBy: string
  /** The step of that run in which it waits. */
  readonly waitedForIn: string
  /** The lasting helper that answers. Without one it is Nyx. */
  readonly helperId: string
  readonly sessionId: string
  readonly durable: boolean
  readonly controller: AbortController
  /** What the owner was asked and hasn't answered. */
  readonly questions: Set<string>
  /** The questions on which this run waits, its helpers' included, with what to call when they are answered. */
  readonly waits: Map<string, () => void>
  /** What began it. */
  readonly req: AgentChatRequest
  /** Its steps that go on beside the conversation. */
  readonly beside: Map<string, OpenStep>
  /** Messages of the owner that it took up, and hasn't answered yet. */
  heard: LiveRun[]
  selectiveStop?: string
  scoped?: boolean
  /** Process-local reference to a live owner turn. Never hydrate it from a message or a saved task. */
  coordinator?: Coordinator
  worker?: boolean
  needsOwner?: string
  // Tool names only. A worker cannot hide a referral in its free-form report.
  notRun?: Set<string>
  /** What was said about its work somewhere else, and that it hasn't read. */
  readonly passed: Words[]
  /** What came of other work, and that has to wait for the end of a step. */
  readonly news: (() => void)[]
  /** Answers that stood before the end, and that nobody got who waits for this run. */
  readonly untold: string[]
  /** Called when there is something new to read. */
  onWords: (() => void) | undefined
  /** An answer stands, and only what goes on beside is open. */
  isIdle: boolean
  /** Whoever waits for the answer. */
  readonly answer: Answer
  /** Counts from the moment in which its turn comes. */
  clock: WorkClock
  /** So long may it work. A helper never gets more than is left of the work that it is for. */
  workLimitMs: number
  /** Everything up to this message is in the conversation. What follows comes from the run's stream. */
  baseMessageId: number | undefined
  outcome?: import('./turn/mission.ts').Outcome
  status: RunStatus
  /** The owner deleted the conversation, so nothing of this run may be written down any more. */
  isForgotten?: boolean
}

const MAX_RESUMES = 3
const RESUME_WITHIN_MS = 25 * 3_600_000
const DEFAULT_WORK_MS = 2 * 3_600_000
/** A step that is taken back gets this long to end. */
const STOPPED_WITHIN_MS = 3000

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
      message: run.req.message,
      ...(run.baseMessageId === undefined ? {} : { baseMessageId: run.baseMessageId }),
    }))
  }

  private of(sessionId: string): LiveRun[] {
    return [...this.runs.values()].filter(run => run.sessionId === sessionId)
  }

  /** Stop everything that runs or waits in a conversation. */
  stopSession(sessionId: string): boolean {
    const runs = this.of(sessionId)
    for (const run of runs) {
      delete run.selectiveStop
      run.controller.abort(new Error('Stopped by the owner.'))
    }
    return runs.length > 0
  }

  stop(runId: string): boolean {
    const run = this.runs.get(runId) ?? [...this.runs.values()].find(({ heard }) => heard.some(({ id }) => id === runId))
    if (run && run.heard.length && run.durable && run.req.audience === 'private' &&
        !run.controller.signal.aborted && run.heard.every(other => other.durable)) {
      // In-flight operations may serve either goal. Suspend them all first.
      this.parts.runs.separate([run.id,...run.heard.map(other => other.id)], runId)
      run.selectiveStop = runId
      this.announce(runId)
    }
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
    // Whoever wrote last reads along.
    const { onEvent } = run.heard.at(-1)?.req ?? req
    onEvent?.(event)
  }

  keep(run: LiveRun, message: Parameters<AgentSessionStore['appendMessage']>[1]): StoredMessageRecord {
    if (run.isForgotten === true) throw new Error('The owner deleted this conversation.')
    // The same session may host owner messages, @mentions and scheduled work. Only
    // the live turn knows which ones can be used in the primary bot's daily review.
    const direct = run.helperId === '' && run.parentId === '' && run.waitedForBy === '' &&
      isOwnerActor(run.req.actor ?? '') && !MACHINE_CHATS.test(run.sessionId) && !/^(?:app-with-|job:)/.test(run.sessionId)
    const row = message.role === 'assistant' && run.helperId !== '' ? { ...message, helperId: run.helperId } : message
    const guarded = scopedWork(row) ? { ...row, contextRefs: workReferences(row.contextRefs, run.helperId) } : row
    return this.parts.store.appendMessage(run.sessionId, guarded, direct ? run.id : undefined)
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

  /** This run, and all that wait for it. */
  private lineOf(run: LiveRun): LiveRun[] {
    const line = [run]
    for (let next = this.runs.get(run.waitedForBy); next !== undefined && !line.includes(next); next = this.runs.get(next.waitedForBy)) line.push(next)
    return line
  }

  /** How many hand work on to each other here, this run included. */
  depthOf(runId: string): number {
    const run = this.runs.get(runId)
    return run === undefined ? 0 : this.lineOf(run).length
  }

  /** Whose work a run is: that of the nearest lasting helper in its line, or of nobody but Nyx. */
  helperOf(run: LiveRun): string | undefined { return this.lineOf(run).find(({ helperId }) => helperId !== '')?.helperId }
  mayWait(run: LiveRun): boolean { return this.lineOf(run).some(({ durable }) => durable) }

  noteQuestion(question: PendingImApproval): void {
    const run = this.runs.get(question.runId ?? '')
      ?? [...this.runs.values()].find(item => item.sessionId === question.sessionId && item.status === 'running')
    if (run === undefined) return
    // Everybody who waits for it waits for the owner now, and the chat at the end of the line shows the question.
    for (const target of this.lineOf(run)) {
      if (!target.waits.has(question.code)) target.waits.set(question.code, target.clock.wait())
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
   * Start a turn without waiting for it. One conversation has one turn at a time. What the owner writes meanwhile is
   * taken up by the turn at work, also while that one waits for a yes. Only rooms have no such inbox.
   */
  start(req: AgentChatRequest): { readonly runId: string, readonly sessionId: string, readonly result: Promise<AgentChatResult> | undefined } {
    const { runs, store, teammates } = this.parts
    const original = req.clientKey === undefined ? undefined : storable(req, { withFiles: true })
    const receipt = original && req.clientKey !== undefined
      ? { clientKey: req.clientKey, digest: requestDigest({ ...original, allowedTools: original.allowedTools?.slice().sort() }) }
      : undefined
    const known = receipt && runs.byClientKey(receipt.clientKey, receipt.digest)
    if (known !== undefined) return { runId: known.id, sessionId: known.sessionId, result: undefined }

    const appBot = req.sessionId?.startsWith('app-with-') && !MACHINE_CHATS.test(req.sessionId) ? helperOfChat(req.sessionId) : undefined
    const target = req.teammateId ?? appBot
    const sentTo = target === undefined ? undefined : teammates.get(target)
    const actor = req.actor ?? (sentTo === undefined ? 'owner' : `teammate:${sentTo.id}`)
    // In a chat with Nyx the owner can name a helper, and then that one answers there.
    const isWithHer = req.teammateId === undefined && isOwnerActor(actor) && (req.audience ?? 'private') === 'private' && !MACHINE_CHATS.test(req.sessionId ?? '') && req.sessionId?.startsWith('app-with-') !== true
    const helper = sentTo ?? (isWithHer ? namedIn(req.message, teammates.list()) : undefined)
    const session = store.ensureSession({
      ...(req.sessionId === undefined ? {} : { id: req.sessionId }),
      title: req.message.slice(0, 60),
      // A chat that begins with the name of a helper is still hers.
      role: req.role ?? sentTo?.role ?? 'coordinator',
      ...(req.routeOverride === undefined ? {} : { routeOverride: req.routeOverride }),
      ...(req.audience === undefined ? {} : { audience: req.audience }),
    })
    const audience = resolveAudience(session.id, session.audience, req.audience ?? 'private')
    // In a room nothing is taken up, so there a new message takes the place of one that waits for a yes.
    if (audience !== 'private' && isOwnerActor(actor)) {
      for (const run of this.of(session.id)) if (run.status === 'waiting') run.controller.abort(new Error('The owner wrote something new instead.'))
    }
    const full = { ...req, sessionId: session.id, actor, audience, ...(helper === undefined ? {} : { teammateId: helper.id }) }
    const run = newRun({ id: `run_${randomUUID()}`, parentId: req.parentRunId ?? '', waitedForBy: req.forRunId ?? req.parentRunId ?? '', durable: req.durable === true, req: full })
    const parent = this.runs.get(run.waitedForBy)
    if (parent?.coordinator && !parent.controller.signal.aborted && session.id.startsWith(parent.sessionId+':sub:') &&
        (actor === 'subagent' || actor.startsWith('teammate:'))) run.coordinator = parent.coordinator
    runs.add({
      id: run.id,
      ...receipt,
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
    void before.then(() => { if (this.runs.get(run.id) === run) this.work(run, req, resumed).then(run.answer.resolve, run.answer.reject) })
    void run.answer.promise.catch(() => undefined).finally(() => { req.signal?.removeEventListener('abort', onOutsideAbort) })
    // A message that was taken up is answered before the turn that did it ends. The next one waits for both.
    const end = Promise.allSettled([before, run.answer.promise]).then(() => undefined)
    this.lines.set(run.sessionId, end)
    void end.then(() => { if (this.lines.get(run.sessionId) === end) this.lines.delete(run.sessionId) })
    for (const other of this.of(run.sessionId)) if (this.waiting(other).length > 0) other.onWords?.()
    return run.answer.promise
  }

  /** Keep the original queue position and listeners. Never replay a cancelled
   * tool call and never complete another request as a side effect of Stop. */
  private async work(run: LiveRun, req: AgentChatRequest, resumed?: Resumed): Promise<AgentChatResult> {
    try { return await this.workOnce(run, req, resumed) }
    catch (error) {
      if (!run.selectiveStop) throw error
      const stopped = run.selectiveStop
      const group = [run,...run.heard]
      const remaining = group.filter(r => r.id !== stopped)
      const first = remaining[0]!
      for (const r of run.heard) if (r.id === stopped) {
        r.answer.resolve({sessionId:r.sessionId,runId:r.id,text:'',thinking:'',routeUsed:'',steps:0})
      }
      if (this.parts.isStopping || run.isForgotten) {
        for (const r of remaining) if (r !== run) r.answer.resolve({sessionId:r.sessionId,runId:r.id,text:'',thinking:'',routeUsed:'',steps:0})
        throw error
      }
      const next = newRun({id:first.id,parentId:first.parentId,waitedForBy:first.waitedForBy,
        durable:first.durable,req:{...first.req,sessionId:first.sessionId}})
      next.heard = remaining.slice(1)
      next.scoped = true
      next.baseMessageId = this.parts.store.listMessages(next.sessionId,1)[0]?.id
      this.runs.set(next.id,next)
      this.hub.open(next.id,1)
      this.hub.publish(next.id,{type:'resumed'})
      const abort = () => next.controller.abort(first.req.signal?.reason)
      first.req.signal?.addEventListener('abort',abort,{once:true})
      if (first.req.signal?.aborted) abort()
      try {
        const task = this.work(next,next.req,{messageSaved:true,round:1})
        if (first !== run) {
          void task.then(first.answer.resolve,first.answer.reject)
          await task
          throw error
        }
        return await task
      } finally { first.req.signal?.removeEventListener('abort',abort) }
    }
  }

  /** The turn of a run, and what follows from how it ends. */
  private workOnce(run: LiveRun, req: AgentChatRequest, resumed: Resumed | undefined): Promise<AgentChatResult> {
    return this.execute(run, req, resumed).then((result) => {
      const isHeardByLater = run.heard.length > 0
      const done = { ...result, text: [...run.untold, result.text].filter(Boolean).join('\n\n'), ...(isHeardByLater ? { leftToTell: run.untold.join('\n\n') } : {}) }
      this.publish(run, req, { type: 'done', sessionId: run.sessionId, text: done.text, routeUsed: done.routeUsed, steps: done.steps })
      if (isHeardByLater) this.tellHeard(run, result)
      else this.announceAnswer(run, run, done.text)
      this.announce(run.id)
      // A content-free signal for local setup timing. An empty reply can contain a synthetic notice.
      if (run.parentId === '' && req.actor?.startsWith('web-app:') && req.audience === 'private' &&
        !MACHINE_CHATS.test(run.sessionId) && !run.controller.signal.aborted && !result.saidNothing &&
        result.steps > 0 && result.routeUsed && result.text.trim()) {
        this.parts.kernel.emit('agent:private-app-reply', undefined)
      }
      return { ...done, ...(run.needsOwner ? {needsOwner:run.needsOwner} : {}),
        ...(run.notRun?.size ? {notRun:[...run.notRun]} : {}) }
    }, (reason: unknown) => {
      if (run.selectiveStop) {
        if (run.selectiveStop === run.id) this.publish(run,req,{type:'failed',status:'stopped',error:'Stopped by the owner.'})
        throw reason
      }
      // Whatever broke off when the time was over, that is why.
      const error: unknown = run.controller.signal.reason instanceof TookTooLongError ? run.controller.signal.reason : reason
      const problem = explainLlmProblem(error)
      const message = problem?.words ?? (error instanceof Error ? error.message : String(error))
      const { isStopping } = this.parts
      const status: RunStatus = !run.controller.signal.aborted || error instanceof TookTooLongError ? 'failed' : isStopping ? 'interrupted' : 'stopped'
      // A lasting run keeps its open status while Nyx shuts down, and goes on at the next start.
      if (!(isStopping && run.durable)) {
        this.setStatus(run, status, message)
        // They share the fate of this run. Only whoever began it hears why.
        for (const other of isStopping ? [] : run.heard) this.setStatus(other, status, message)
      }
      this.publish(run, req, { type: 'failed', status, error: message })
      // Who waits for the answer, like a chat app, gets the plain words too.
      throw problem === undefined ? error : new Error(message, { cause: error })
    }).finally(() => {
      for (const other of run.selectiveStop ? [] : run.heard) {
        // It goes on with this run after the start, and whoever waits for its answer has to know that.
        if (this.parts.isStopping && run.durable) other.answer.reject(new Error('Nyx is shutting down.'))
        else other.answer.resolve({ sessionId: run.sessionId, runId: other.id, text: '', thinking: '', routeUsed: '', steps: 0 })
      }
      this.runs.delete(run.id)
      this.hub.end(run.id)
      if (run.isForgotten !== true && !this.parts.isStopping) this.writeNews(run)
    })
  }

  private announceAnswer(run: LiveRun, asked: LiveRun, text: string): void {
    if (run.parentId !== '') return
    this.parts.kernel.emit<FinishedAnswer>('agent:answer', { runId: asked.id, sessionId: run.sessionId, actor: asked.req.actor ?? 'owner', text: withoutSources(text), watched: this.hub.isWatched(run.id) })
  }

  /** A synchronous subscriber may stop the process as soon as it sees the answer. */
  private commitAnswered(answered: readonly LiveRun[]): void {
    this.parts.runs.complete(answered.map(run => run.id), Date.now(), answered.map(run => run.outcome ?? 'done'))
    for (const run of answered) run.status = run.outcome ?? 'done'
  }

  /** The answer goes to the message that the owner wrote last. The ones before it hear that it stands there. */
  private tellHeard(run: LiveRun, result: AgentChatResult, keep = 0): void {
    const heard = run.heard.splice(keep)
    for (const other of heard) {
      const isLast = other === heard.at(-1)
      if (isLast) this.announceAnswer(run, other, result.text)
      this.announce(other.id)
      other.answer.resolve({ ...result, runId: other.id, text: isLast ? result.text : '' })
    }
  }

  // What reaches a turn while it is at work.

  /** What the owner wrote in this conversation since the run began, in its order. From here on it belongs to the run. */
  private waiting(run: LiveRun): LiveRun[] {
    if (run.parentId !== '' || MACHINE_CHATS.test(run.sessionId) || run.req.audience !== 'private') return []
    const others = this.of(run.sessionId).filter(other => other !== run)
    // A mention can address a different bot in the same chat. Keep its permissions and device scope separate.
    const end = others.findIndex(({ status, baseMessageId, controller, req }) =>
      status !== 'queued' || baseMessageId !== undefined || controller.signal.aborted || req.replaces !== undefined ||
      req.teammateId !== run.req.teammateId || req.toolTarget?.tool !== run.req.toolTarget?.tool || req.toolTarget?.id !== run.req.toolTarget?.id ||
      req.toolTarget?.app !== run.req.toolTarget?.app || req.toolTarget?.pairedAt !== run.req.toolTarget?.pairedAt || !isOwnerActor(req.actor ?? ''))
    return end < 0 ? others : others.slice(0, end)
  }

  hasPassed(run: LiveRun): boolean { return run.passed.length > 0 }

  /** Until there is something to read for this turn. */
  written(run: LiveRun): Promise<void> {
    if (this.waiting(run).length > 0 || run.passed.length > 0) return Promise.resolve()
    return new Promise((resolve) => { run.onWords = resolve })
  }

  /** Everything that came for this turn since its last step. The caller writes it into the conversation. */
  takeUp(run: LiveRun): { readonly owners: readonly LiveRun[], readonly passed: readonly Words[] } {
    run.isIdle = false
    this.writeNews(run)
    const owners = this.waiting(run)
    for (const other of owners) {
      this.runs.delete(other.id)
      run.heard.push(other)
      this.setStatus(other, 'running')
      this.hub.publish(other.id, { type: 'taken-up', runId: run.id, after: this.hub.lastSeq(run.id) })
      this.hub.end(other.id)
    }
    return { owners, passed: run.passed.splice(0) }
  }

  /** An answer stands, but a step of the run is still open. */
  answered(run: LiveRun, req: AgentChatRequest, result: AgentChatResult, keep = 0): void {
    // A progress update does not complete owner requests that still need review.
    if (keep && run.heard.length <= keep) return
    this.commitAnswered(run.heard.slice(keep))
    this.publish(run, req, { type: 'answered' })
    if (run.heard.length > 0) this.tellHeard(run, result, keep)
    else run.untold.push(result.text)
    this.writeNews(run)
  }

  private writeNews(run: LiveRun): void { for (const write of run.news.splice(0)) write() }

  /**
   * Write into a chat what came of other work, though nobody asked just now. A turn at work there gets it after its step.
   * @returns whether there is such a chat.
   */
  tell(sessionId: string, words: string, { fromWork, helperId, marks }: { readonly fromWork: string, readonly helperId?: string, readonly marks: string }): boolean {
    const { sources, store } = this.parts
    if (MACHINE_CHATS.test(sessionId) || store.getSession(sessionId)?.audience !== 'private' || words.trim() === '') return false
    // The pages behind it get the ids of this chat.
    const text = sources.link(sessionId, sources.takeOver(sessionId, words).reply)
    const news = { sessionId, text, fromWork, helperId: helperId ?? '', marks }
    const run = this.of(sessionId).find(({ status }) => status !== 'queued')
    // A step that waits for a yes may stand open for a day. The screen shows the news at once, and she reads them after the step.
    const isHeldUp = run?.status === 'waiting' && run.beside.size === 0
    if (run === undefined || run.isIdle || isHeldUp) this.showNews(run, news)
    if (run === undefined || run.isIdle) {
      this.writeDown(news)
      return true
    }
    // Until then it stands on disk, because a restart may come first.
    const kept = store.keepNews(news)
    run.news.push(() => {
      this.writeDown(kept)
      if (!isHeldUp) this.showNews(run, kept)
    })
    return true
  }

  private showNews(run: LiveRun | undefined, { text, fromWork, helperId }: Omit<OpenNews, 'id'>): void {
    if (run !== undefined) this.hub.publish(run.id, { type: 'news', text, fromWork, ...(helperId === '' ? {} : { helperId }) })
  }

  private writeDown({ id, sessionId, text, fromWork, helperId, marks }: Omit<OpenNews, 'id'> & { readonly id?: number }): void {
    const { kernel, sentinel, store } = this.parts
    if (store.getSession(sessionId) !== undefined) {
      sentinel?.startMarked(marks, sessionId, text)
      store.appendMessage(sessionId, { role: 'assistant', content: text, fromWork, ...(helperId === '' ? {} : { helperId }) })
      kernel.emit('agent:news', { sessionId })
    }
    if (id !== undefined) store.dropNews(id)
  }

  /** What the owner said about work that goes on, for the turn that does it. `from` is the chat where they said it. */
  pass(sessionId: string, { text, from, read }: Words & { readonly from?: string }): boolean {
    const run = this.of(sessionId).find(({ status }) => status !== 'queued')
    if (run === undefined) return false
    const { sentinel } = this.parts
    if (from === undefined) sentinel?.noteGiven(sessionId, text)
    else sentinel?.startMarked(from, sessionId, text)
    run.passed.push({ text, ...(read === undefined ? {} : { read }) })
    run.onWords?.()
    return true
  }

  /** What a conversation of hers did last, as she would say it herself. */
  lastSteps(sessionId: string, most: number = 6): string[] {
    return this.parts.store.listMessages(sessionId, 60).flatMap(({ toolCalls }) => toolCalls).slice(-most).map(({ name, arguments: args }) => `${name} ${JSON.stringify(args).slice(0, 200)}`)
  }

  /** A step that goes on beside this chat: look how far it is, pass on what the owner adds, or take it back. */
  async steer(sessionId: string, stepId: string, what: 'look' | 'say' | 'stop', words: string): Promise<object> {
    const run = this.of(sessionId).find(({ beside }) => beside.has(stepId))
    const step = run?.beside.get(stepId)
    if (run === undefined || step === undefined) throw new Error('This step is over. What became of it stands in this chat, or comes in a moment.')
    if (what === 'stop') {
      if (step.isOver) return { stopped: false, note: 'It was over before that. What it brought comes next.' }
      step.controller.abort(new Error('Stopped by the owner.'))
      await Promise.race([step.done, new Promise(resolve => setTimeout(resolve, STOPPED_WITHIN_MS).unref())])
      // One that doesn't end at once still brings its last words later.
      if (!step.isOver) return { stopped: false, note: 'It was told to stop, and hasn\'t ended yet.' }
      run.beside.delete(stepId)
      return { stopped: true, ...(step.outcome === undefined ? {} : { itSaid: step.outcome.output.slice(0, 1000) }) }
    }
    const helper = [...this.runs.values()].find(({ waitedForBy, waitedForIn }) => waitedForBy === run.id && waitedForIn === step.callId)
    if (what === 'say') {
      if (helper === undefined || !this.pass(helper.sessionId, { text: words, from: sessionId })) throw new Error('Nobody is at work in this step who could hear it. Stop it and begin again in another way, or wait for it.')
      return { passedOn: true }
    }
    if (helper !== undefined) this.parts.sentinel?.passMarks(helper.sessionId, sessionId)
    return { step: step.call.name, waitsForTheOwner: (helper ?? run).questions.size > 0, ...(helper === undefined ? {} : { didLast: this.lastSteps(helper.sessionId) }) }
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
    const unlimited = (!!waiting && run.coordinator?.continuous===true && req.maxSteps===undefined) ||
      (req.actor === 'goal' && req.maxSteps === Infinity) || run.parentId === '' && isOwnerActor(req.actor ?? 'owner') && req.audience === 'private' &&
      !MACHINE_CHATS.test(run.sessionId) && req.maxSteps === undefined && !req.exactTools
    const own = this.parts.options.maxWorkMs ?? (unlimited ? Infinity : DEFAULT_WORK_MS)
    run.workLimitMs = waiting === undefined ? own : Math.max(0, Math.min(own, waiting.workLimitMs - waiting.clock.workedMs))
    this.setStatus(run, 'running')
    const result = await this.runTurn(this, run, req, resumed)
    signal.throwIfAborted()
    this.commitAnswered([run, ...run.heard])
    return result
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
      const { partOf } = JSON.parse(stored.requestJson) as StoredRequest
      if (partOf !== undefined && this.runs.has(partOf)) {
        // The run that had read this message goes on, and answers it.
        const primary=this.runs.get(partOf)!
        const child=newRun({ id:stored.id, parentId:stored.parentId, waitedForBy:'', durable:stored.durable,
          req:{ ...JSON.parse(stored.requestJson),sessionId:stored.sessionId } })
        child.status='running'
        runs.setStatus(stored.id,'running')
        primary.heard.push(child)
        continue
      }
      if (!stored.durable || now - stored.updatedAt > RESUME_WITHIN_MS) {
        runs.setStatus(stored.id, 'interrupted', 'Nyx restarted before this was finished.')
        continue
      }
      // A question of hers can wait through any number of restarts. Only work that is cut off again and again is given up.
      if (stored.status !== 'waiting' && stored.resumes - stored.waited >= MAX_RESUMES) {
        const error = 'Nyx restarted several times during this, so Nyx stopped trying.'
        runs.setStatus(stored.id, 'failed', error)
        this.parts.kernel.emit('agent:resumed-failure', { sessionId: stored.sessionId, error })
        continue
      }
      this.resume(stored)
      resumed += 1
    }
    for (const news of this.parts.store.listOpenNews()) {
      const [run] = this.of(news.sessionId)
      if (run === undefined) { this.writeDown(news); continue }
      // The step that was cut off comes to its end first.
      this.showNews(run, news)
      run.news.push(() => { this.writeDown(news) })
    }
    return resumed
  }

  private resume(stored: StoredRun): void {
    const { kernel, runs, store } = this.parts
    runs.noteResume(stored)
    const { allowedTools, partOf: _partOf, scoped, ...request } = JSON.parse(stored.requestJson) as StoredRequest
    const req = { ...request, sessionId: stored.sessionId, ...(allowedTools === undefined ? {} : { allowedTools: new Set(allowedTools) }) }
    const run = newRun({ id: stored.id, parentId: stored.parentId, waitedForBy: '', durable: true, req })
    run.scoped = !!scoped
    run.baseMessageId = stored.messageSaved ? store.listMessages(stored.sessionId, 1)[0]?.id : undefined
    void this.enqueue(run, req, { messageSaved: stored.messageSaved, round: stored.resumes + 1 }).then((done) => {
      // Whoever waited for this answer before the restart is gone, so the channels deliver it themselves.
      kernel.emit('agent:resumed-answer', { sessionId: done.sessionId, actor: stored.actor, title: stored.title, text: done.leftToTell ?? done.text })
    }, (reason: unknown) => {
      kernel.emit('agent:resumed-failure', { sessionId: stored.sessionId, error: reason instanceof Error ? reason.message : String(reason) })
    })
  }
}

function openAnswer(): Answer {
  let settle: Pick<Answer, 'resolve' | 'reject'> | undefined
  const promise = new Promise<AgentChatResult>((resolve, reject) => { settle = { resolve, reject } })
  if (settle === undefined) throw new Error('A promise always begins at once.')
  return { promise, ...settle as Pick<Answer, 'resolve' | 'reject'> }
}

const newRun = (about: Pick<LiveRun, 'id' | 'parentId' | 'waitedForBy' | 'durable'> & { readonly req: AgentChatRequest & { readonly sessionId: string } }): LiveRun => ({
  ...about,
  sessionId: about.req.sessionId,
  helperId: about.req.teammateId ?? '',
  waitedForIn: about.req.forCallId ?? '',
  beside: new Map(),
  heard: [],
  passed: [],
  news: [],
  untold: [],
  onWords: undefined,
  isIdle: false,
  answer: openAnswer(),
  controller: new AbortController(),
  questions: new Set(),
  waits: new Map(),
  clock: new WorkClock(),
  workLimitMs: 0,
  baseMessageId: undefined,
  status: 'queued',
})
