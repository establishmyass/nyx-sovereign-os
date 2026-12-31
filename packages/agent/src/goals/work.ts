/**
 * Works on the goals while the owner does something else. The model does the work, and this decides by itself, in code,
 * when a goal goes on, waits, ends or needs the owner. So no answer of a model keeps her busy without end.
 * @module @nyx-os/agent/goals/work
 */

import { createHash } from 'node:crypto'
import { NyxError } from '@nyx-os/kernel'
import type { FileChange, FileChangeGuard } from '@nyx-os/workspace'
import type { InterruptedStep } from './changes.ts'
import type { Operation, Resolution } from './reviews.ts'
import { checkFiles, writes } from './evidence.ts'
import type { GoalStore } from './store.ts'
import type { Goal, GoalQuestion, GoalReport, GoalStep, GoalVerdict, GoalWorker } from './types.ts'
import { NO_REPORT, NO_VERDICT, STEP_INPUT_LIMIT, aboutTurn, checkMessage, readVerdict, sinceLastTurn, turnMessage, type Verdict } from './words.ts'

/** So many turns in a row may bring nothing new, claims be refused, or tries break off, before the owner is asked. */
const MOST_IN_A_ROW = 3
// Only an authorized empty Sent search qualifies. Delays and attempt count survive restarts.
const RECEIPT_DELAYS_MS = [30_000, 90_000] as const
const RETRY_MS = [60_000, 300_000] as const
/** So many goals are worked on side by side. One that waits for a yes doesn't count. */
const MOST_AT_ONCE = 3
// The worker yields via goal_update. The review and repair prompts below are bounded protocols.
const CHECK_STEPS = 8
const KEPT_STEPS = 12
/** The turn broke off because Nyx stops or starts again. */
const GOES_OFF = /Nyx is shutting down/
/** Steps that say nothing about how far the work is. */
const NO_PROGRESS = /^(?:goal_|tool_search$|skill_read$|context_fold$)/
const toolLabel = (name: string): string => /^[a-zA-Z0-9_-]{1,80}$/.test(name) ? name : 'tool'
const REVIEWED = {
  applied: 'The owner verified that the interrupted operations took effect. Do not repeat them.',
  retry: 'The owner verified that the operation did not take effect. Try that identical operation once, subject to current permissions.',
}

const VERIFIED = {
  accepted: 'The outgoing transport accepted this submission. This is not proof of receipt by the recipient. Do not repeat it.',
  'sent-copy': 'The original mail account has a matching provider-side sent copy. Do not repeat the send. This does not establish delivery to the recipient.',
  sent: 'The provider confirmed this exact send. Do not send again.',
  confirmed: 'The provider confirmed this exact event. Do not create it again.',
  scheduled: 'The local scheduler verified the original saved plan. Do not create it again.',
} as const

export type GoalOutcome = 'went-on' | 'waits' | 'asks' | 'done' | 'broke-off' | 'cut-off' | 'let-go'

/** No implicit spending cap. Keep the independent execution checkpoint. */
export const USUAL_LIMITS = { limitUsd: 0, limitTurns: 0 } as const

export interface GoalNews {
  readonly goal: Goal
  readonly is: 'done' | 'asks'
}

interface MailContinuation extends Operation {
  readonly began: number
}

interface OpenTurn {
  readonly resumeMail?: MailContinuation
  readonly goalId: string
  readonly wish: string
  readonly sessionId: string
  readonly pending: Map<string, FileChange>
  readonly previous: readonly FileChange[]
  readonly controller: AbortController
  /** What she asked the owner in this turn. While that is open, another goal may go on. */
  readonly questions: Set<string>
  /** How often the owner added something that she read in this very turn. */
  heard: number
  report: GoalReport | undefined
}

export interface GoalWorkOptions {
  readonly store: GoalStore
  readonly tell: (news: GoalNews) => Promise<void>
  readonly ended: (goal: Goal) => void
}

export class GoalWork {
  worker: GoalWorker | undefined
  isStopping = false
  private readonly store: GoalStore
  private readonly options: GoalWorkOptions
  private readonly open = new Map<string, OpenTurn>()
  private readonly checking = new Map<string, AbortController>()

  constructor(options: GoalWorkOptions) {
    this.options = options
    this.store = options.store
  }

  fileGuard(sessionId: string, callId?: string): FileChangeGuard {
    const turn = this.open.get(goalOf(sessionId) ?? '')
    if (!turn || turn.sessionId !== sessionId || !callId || !/^\d+:\d+$/.test(callId)) throw new Error('No active goal file operation.')
    return {
      previous: turn.previous,
      prepare: change => {
        if (this.isStopping || turn.controller.signal.aborted || this.open.get(turn.goalId) !== turn || this.store.need(turn.goalId).status !== 'active') {
          throw new Error('The goal is no longer active.')
        }
        if ([...turn.pending.values()].some(other => other.path === change.path)) throw new Error('Another change to this file is pending.')
        this.store.changes.prepare(sessionId, callId, change)
        turn.pending.set(callId, change)
      },
    }
  }

  isWorkingOn(goalId: string): boolean { return this.open.has(goalId) || this.checking.has(goalId) }
  canRetry(id: string): boolean {
    const step = this.store.reviews.retryable(id)
    return !!step && (step.tool === 'schedule_manage' || this.worker?.retryable?.(step) === true)
  }

  allowStep(session: string, call: string | undefined, tool: string, args: Record<string, unknown>): boolean {
    const id = goalOf(session)
    if (!id) return true
    const open = this.open.get(id)
    const active = open?.sessionId === session && !open.controller.signal.aborted && this.store.need(id).status === 'active'
    const automatic = active && open.resumeMail && this.canSubmitMail(session) ? open.resumeMail : undefined
    return this.store.reviews.allow(id, session, active ? call : undefined, tool, args, automatic)
  }

  /** A stop or an amendment invalidates mail from this turn, even while SMTP is replying. */
  canSubmitMail(session: string): boolean {
    const id = goalOf(session)
    if (!id) return false
    const open = this.open.get(id)
    if (!open || open.sessionId !== session || open.controller.signal.aborted || this.isStopping) return false
    const goal = this.store.need(id)
    if (goal.status !== 'active' || goal.turns !== Number(session.split(':').at(-1)) || goal.wish !== open.wish) return false
    const resume = open.resumeMail
    if (!resume) return true
    const age = Date.now() - resume.began
    return age >= 0 && age <= 300_000
  }

  /** A successfully staged draft is not a successful delivery. Only consider the exact retry's durable result. */
  private async checkRetry(goal: Goal, session: string, step: GoalStep, signal: AbortSignal): Promise<void> {
    if (signal.aborted || !step.callId || !this.store.reviews.origin(session, step.callId, step.tool)) return
    const limit = AbortSignal.any([signal, AbortSignal.timeout(8000)])
    const deadline = Promise.withResolvers<undefined>()
    limit.addEventListener('abort', () => deadline.resolve(undefined), { once: true })
    let proof
    try {
      proof = await Promise.race([this.worker?.reconcile?.(goal, session, step, limit, 'local'), deadline.promise])
    } catch { /* Unavailable evidence must keep the goal open. */ }
    if (limit.aborted || this.isStopping || !proof || proof === 'pending' || !Object.hasOwn(VERIFIED, proof)) return
    this.store.reviews.verified(goal.id, session, step.callId, step.tool)
    this.store.note(goal.id, 'delivery', `${session} ${step.callId} ${toolLabel(step.tool)}: ${proof}`)
  }

  private askRetry(goal: Goal, now: number): Promise<GoalOutcome> {
    const why = /\p{Script=Han}/u.test(goal.wish)
      ? '仍未核实操作结果。请检查目标端和待审批的草稿。不会自动重试。'
      : 'The operation is still unverified. Check the destination and any pending drafts. No automatic retry.'
    return this.ask(goal.id, 'delivery', why, now)
  }
  stop(): void {
    this.isStopping = true
    for (const control of this.checking.values()) control.abort()
  }
  /** False while the money for today is used up. That is no fault of a goal, and passes by itself. */
  private get isReady(): boolean { return this.worker?.isReady?.() !== false }

  /** The most important goal that can go on now. Among equals, the one that waited longest. */
  next(now: number): Goal | undefined {
    const mayStart = this.checking.size + [...this.open.values()].filter(turn => turn.questions.size === 0).length < MOST_AT_ONCE
    if (!mayStart || this.worker === undefined || this.isStopping || !this.isReady) return undefined
    return this.store.list()
      .filter(goal => (goal.status === 'active' || goal.status === 'waiting') && goal.waitUntil <= now && !this.isWorkingOn(goal.id))
      .sort((a, b) => b.priority - a.priority || a.workedAt - b.workedAt || a.createdAt - b.createdAt)[0]
  }

  /** One turn for one goal. */
  async turn(goalId: string, now: number): Promise<GoalOutcome> {
    const { worker, store } = this
    if (worker === undefined) throw new Error('Nobody is there to work on goals.')
    const before = store.need(goalId)
    if (this.isWorkingOn(goalId) || (before.status !== 'active' && before.status !== 'waiting')) return 'let-go'
    if (isOver(before)) return this.ask(goalId, 'limit', overWords(before), now)

    const events = store.events(goalId, 60)
    const since = sinceLastTurn(events)
    const isRepair = before.idle > 0 || since.some(event => event.kind === 'refused')
    const whole = events.slice(0, events.length - since.length).findLast(event => event.kind === 'began')
    const unsaid = whole === undefined ? [] : afterNotes(worker.takeUp(goalId, whole.text))
    // Several in a row can be cut off, and the last of them may not have got to anything.
    const unfinished = store.unfinished(goalId)
    // A legacy "checked" was just an arbitrary note, never an instruction to replay or accept.
    const checked = unfinished.findLast(event => event.kind === 'resolution')?.n ?? 0
    const cutOff = unfinished.filter(event => event.kind === 'began')
    const pending = new Set<InterruptedStep>()
    const recovered: GoalStep[] = []
    const proofs = new Map<string, string>()
    const interrupted: InterruptedStep[] = cutOff.flatMap(({ n, text }) => worker.takeUp(goalId, text).map(step => ({ step, sessionId: text, checked: n <= checked })))
    // A cut after the tool reply but before the turn commits can replay a successful create too.
    // Treat the reply as a hint, then verify the original task in the local scheduler.
    for (const item of interrupted) {
      if (item.checked || !item.step.ok || item.step.tool !== 'schedule_manage') continue
      try {
        if ((JSON.parse(item.step.input) as { op?: unknown }).op !== 'create') continue
      } catch { /* A damaged call provides no proof of what ran. */ }
      item.step = { ...item.step, ok: false, unknownDelivery: true, output: 'Check the saved plan.' }
    }
    const previous = store.changes.attach(goalId, cutOff, checked, interrupted)
    // Hold the worker slot, but neither spend a model turn nor summon a model to interpret uncertain delivery.
    if (interrupted.some(item => item.plan || item.step.unknownDelivery) || store.reviews.pending(goalId)) {
      const controller = new AbortController()
      this.checking.set(goalId, controller)
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
      // An adapter may ignore cancellation. It must never hold a worker slot indefinitely.
      const deadline = Promise.withResolvers<undefined>()
      signal.addEventListener('abort', () => deadline.resolve(undefined), { once: true })
      try {
        for (const item of interrupted) {
          const { step, sessionId } = item
          if (item.plan) {
            let state
            try {
              if (!signal.aborted) state = await Promise.race([worker.inspectChange?.(before, step, item.plan, signal), deadline.promise])
            } catch { /* A missing permission or unreadable path is not a failed write. */ }
            if (this.isStopping) return 'cut-off'
            if (controller.signal.aborted || store.need(goalId).revision !== before.revision) return 'let-go'
            const applied = !signal.aborted && state === 'applied'
            const untouched = !signal.aborted && state === 'untouched' && !step.ok
            const output = applied ? 'Workspace verified the exact resulting bytes. Do not repeat this change.'
              : untouched ? 'The workspace still matches the pre-write state. Check what remains.' : 'The file no longer matches the expected state.'
            item.step = { ...step, input: JSON.stringify({ path: item.plan.path }), ok: applied, unknownDelivery: !applied && !untouched, output }
            store.changes.inspected(item.plan, !applied && !untouched, applied)
            if (applied) {
              if (step.callId) store.reviews.verified(goalId, sessionId, step.callId, step.tool)
              proofs.set(item.plan.path, item.plan.after)
              recovered.push(item.step)
            }
            store.note(goalId, 'delivery', `${sessionId} ${step.callId ?? '-'} ${toolLabel(step.tool)}: ${applied ? 'file-verified' : untouched ? 'file-unchanged' : 'unknown'}`)
            continue
          }
          if (!item.checked && step.unknownDelivery && step.tool === 'mail_draft' && step.callId &&
            store.reviews.replaced(goalId, sessionId, step.callId)) {
            item.step = { ...step, ok: false, unknownDelivery: false, output: 'Already superseded by a later attempt. Check only its outcome. Do not repeat.' }
            continue
          }
          if (!step.unknownDelivery) {
            await this.checkRetry(before, sessionId, step, signal)
            if (controller.signal.aborted || store.need(goalId).revision !== before.revision) return 'let-go'
            continue
          }
          let result
          try {
            if (!signal.aborted) result = await Promise.race([worker.reconcile?.(before, sessionId, step, signal, item.checked ? 'local' : 'probe'), deadline.promise])
          } catch { /* No authoritative evidence. */ }
          if (this.isStopping) return 'cut-off'
          if (controller.signal.aborted || store.need(goalId).revision !== before.revision) return 'let-go'
          // An owner response does not invalidate local receipts for other steps in the same turn.
          if (!signal.aborted && !item.checked && result === 'pending') pending.add(item)
          const proof = !signal.aborted && result && result !== 'pending' && Object.hasOwn(VERIFIED, result) ? result : undefined
          if (!item.checked && (proof || pending.has(item))) store.note(goalId, 'delivery', `${sessionId} ${step.callId ?? '-'} ${toolLabel(step.tool)}: ${proof ?? 'pending'}`)
          if (proof !== undefined) {
            if (proof === 'scheduled') store.reviews.remember(goalId, [item])
            if (step.callId) store.reviews.verified(goalId, sessionId, step.callId, step.tool)
            item.step = { ...step, ok: true, unknownDelivery: false, output: VERIFIED[proof] }
            recovered.push(item.step)
          }
        }
      } finally {
        this.checking.delete(goalId)
      }
    }
    // The original wire must have lost its permission to write before the new turn
    // can receive a single-use permit. A negative result never counts as delivery.
    const candidates = interrupted.filter(item => !item.checked && item.step.unknownDelivery)
    const lone = candidates.length === 1 ? candidates[0] : undefined
    const began = cutOff.at(-1)
    let resumeMail: MailContinuation | undefined
    if (lone && began && cutOff.length === 1 && before.status === 'active' && !before.helper &&
      (!before.tools || before.tools.split(',').includes('mail_draft')) && lone.step.tool === 'mail_draft' &&
      // Only fully visible arguments can be repeated without guessing a truncated value.
      lone.step.callId && lone.step.input.length <= STEP_INPUT_LIMIT && lone.sessionId === began.text && !pending.size && !checked && !lone.step.uncertainChange &&
      events.some(e => e.n === began.n) &&
      !events.some(e => e.n > began.n && ['answer','limits','status','checked','resolution'].includes(e.kind)) &&
      store.reviews.canResumeMail(goalId, interrupted) && Date.now() >= began.at && Date.now() - began.at <= 300_000) {
      const operation = { sessionId: lone.sessionId, callId: lone.step.callId, tool: lone.step.tool }
      if (worker.retireUnsubmittedMail?.(operation)) {
        store.reviews.remember(goalId, [lone])
        const saved = store.reviews.retryable(goalId)
        if (saved && saved.sessionId === operation.sessionId && saved.callId === operation.callId && saved.tool === operation.tool) {
          resumeMail = { ...operation, began: began.at }
          store.note(goalId, 'delivery', operation.sessionId + ' ' + operation.callId + ' mail_draft: not-submitted')
          lone.step = { ...lone.step, ok: false, unknownDelivery: false,
            output: 'SMTP stopped before the body. No message was submitted. If the request still applies, repeat mail_draft once with exactly the JSON above, including the original text. Do not rewrite it, add a greeting, change fields or supply defaults. Wait for the result before reporting completion.' }
        }
      }
    }
    const known = {
      goal: before, events, unsaid,
      cutOff: cutOff.length === 0 ? undefined : interrupted.map(item => item.step),
    }
    // An interrupted send is not a failed send. Do not give another model a chance to
    // repeat it until the owner checks the destination and confirms this exact version.
    const unresolved = interrupted.filter(item => !item.checked && item.step.unknownDelivery)
    if (unresolved.length > 0) {
      if (unresolved.every(item => pending.has(item))) {
        const last = cutOff.at(-1)?.n ?? 0
        const waits = unfinished.filter(event => event.kind === 'receipt-wait' && event.n > last)
        const age = now - (waits[0]?.at ?? now)
        const delay = RECEIPT_DELAYS_MS[waits.length]
        if (delay && age >= 0 && age + delay <= 300_000) {
          const why = /\p{Script=Han}/u.test(before.wish)
            ? '暂未查到发件副本。将再次核对已发送邮件，不会重发。'
            : 'No sent copy found yet. I’ll check the Sent folder again without resending.'
          store.decide(goalId, before.revision, () => {
            store.note(goalId, 'receipt-wait', '', now)
            return store.change(goalId, { status: 'waiting', question: '', waitUntil: now + delay, workedAt: now, why }, now)
          })
          return 'waits'
        }
      }
      for (const item of unresolved) {
        if (!pending.has(item) && !item.plan) store.note(goalId, 'delivery', item.sessionId + ' ' + (item.step.callId ?? '-') + ' ' + toolLabel(item.step.tool) + ': unknown')
      }
      const names = unresolved.slice(0, 10).map(item => toolLabel(item.step.tool)).join(', ')
      store.reviews.remember(goalId, unresolved)
      const why = /\p{Script=Han}/u.test(before.wish)
        ? `中断后无法核实 ${unresolved.length} 项操作（${names}）。操作可能已经生效，未重复执行。请检查目标端，再告诉我下一步。`
        : `No confirmed receipt for ${unresolved.length} step(s) after interruption (${names}). Nothing was repeated. Check the destination first and tell me how to continue.`
      return this.ask(goalId, 'delivery', why, now)
    }
    if (!resumeMail && store.reviews.wait(goalId)) return this.askRetry(before, now)
    const message = turnMessage(known)
    const about = aboutTurn(known)
    // After a verified write, reverting to its preimage is a new external change.
    const guarded = previous.map(plan => proofs.get(plan.path) === plan.after ? { ...plan, before: plan.after } : plan)
    const open: OpenTurn = { goalId, wish: before.wish, ...(resumeMail ? { resumeMail } : {}), previous: guarded, pending: new Map(), sessionId: `goal:${goalId}:turn:${before.turns + 1}`, controller: new AbortController(), questions: new Set(), heard: 0, report: undefined }
    store.decide(goalId, before.revision, () => {
      store.changes.start(goalId, open.sessionId)
      store.note(goalId, 'began', open.sessionId, now)
      return store.change(goalId, { status: 'active', why: '', waitUntil: 0, turns: before.turns + 1, workedAt: now }, now)
    })
    this.open.set(goalId, open)

    const steps: GoalStep[] = [...recovered]
    let hasNew = false
    let uncertain = false
    const onStep = (step: GoalStep): void => {
      const plan = step.callId ? open.pending.get(step.callId) : undefined
      if (plan && step.callId && step.ok && !step.uncertainChange) {
        open.pending.delete(step.callId)
        proofs.set(plan.path, plan.after)
      }
      steps.push(plan ? { ...step, input: JSON.stringify({ path: plan.path }) } : step)
      if (step.unknownDelivery || step.uncertainChange || (plan && !step.ok)) {
        if (step.unknownDelivery && step.callId) store.reviews.remember(goalId, [{ sessionId: open.sessionId, step, checked: false }])
        // A live transport can also lose its final ACK. Leave the turn open in the journal so the
        // same reconciliation runs on the next tick, before the model can respond to the error.
        uncertain = true
        open.controller.abort(new Error('Waiting for a delivery receipt.'))
        return
      }
      if (step.ok && !NO_PROGRESS.test(step.tool) && store.isNew(goalId, fingerprint(step))) hasNew = true
      if (open.report === undefined) this.stopWhenOver(goalId)
    }
    // A continuation has exactly one outstanding delivery. Restrict the actual
    // tool set and the generated prompt together, including discovery hints.
    const scope = resumeMail ? { tools: new Set(['mail_draft']) } : limitOf(before)
    const ask = (text: string, maxSteps: number): Promise<string> => worker.turn({ goalId, ...(before.delegated ? {delegated:true} : {}), sessionId: open.sessionId, message: text, words: message, about, maxSteps, onlyReads: false, isRepair, ...(before.helper === '' ? {} : { helper: before.helper }), ...scope, signal: open.controller.signal, onStep })
    try {
      let said = await ask(message, Infinity)
      if (open.report === undefined && !open.controller.signal.aborted) said = await ask(NO_REPORT, 6) || said
      if (this.isStopping) return 'cut-off'
      if (uncertain || open.pending.size) return 'went-on'
      if (store.reviews.pending(goalId)) {
        for (const step of steps.slice(recovered.length)) await this.checkRetry(before, open.sessionId, step, open.controller.signal)
        if (this.isStopping) return 'cut-off'
        if (open.controller.signal.aborted || store.need(goalId).status !== 'active') return 'let-go'
        if (store.reviews.wait(goalId, true)) return this.askRetry(before, Date.now())
      }
      store.changes.stage(goalId, [...writes(steps), ...(open.report?.files ?? [])], proofs)
      const now2 = Date.now()
      const goal = store.need(goalId)
      // The owner gave it up or put it aside meanwhile, and their word counts.
      if (goal.status !== 'active' || (open.controller.signal.aborted && !isOver(goal))) return 'let-go'
      const report: GoalReport = open.report ?? { state: 'working', text: said.slice(0, 600) }
      store.note(goalId, 'turn', report.text === '' ? said.slice(0, 600) : report.text, now2)
      // They added something that this turn didn't get to read, so the next one begins with that, whatever this one says.
      const outcome = this.hasAnswer(goalId) ? 'went-on' : await this.settle(goal, report, { steps, hasNew }, now2)
      // A power cut while the read-only reviewer is thinking must keep the mutation journal.
      if (!this.isStopping && outcome !== 'cut-off' && outcome !== 'broke-off' && outcome !== 'let-go') store.finishTurn(goalId)
      return outcome
    } catch (error) {
      // It starts again with the next start of Nyx, and hears what was cut off.
      if (this.isStopping || GOES_OFF.test(String(error))) return 'cut-off'
      if (uncertain) return 'went-on'
      return await this.brokeOff(open, error instanceof Error ? error : new Error(String(error)), hasNew)
    } finally {
      this.open.delete(goalId)
    }
  }

  private async settle(goal: Goal, report: GoalReport, { steps, hasNew }: { readonly steps: readonly GoalStep[], readonly hasNew: boolean }, now: number): Promise<GoalOutcome> {
    const { store } = this
    switch (report.state) {
      case 'done': return this.check(goal, report.text, steps)
      case 'stuck': return this.ask(goal.id, 'stuck', report.text, now)
      case 'waiting':
        store.change(goal.id, { status: 'waiting', why: report.text, waitUntil: now + (report.waitMinutes ?? 60) * 60_000, idle: 0, failures: 0 }, now)
        return 'waits'
      case 'working': {
        const idle = hasNew ? 0 : goal.idle + 1
        this.judge(goal.id, hasNew ? 'new' : 'nothing-new')
        store.change(goal.id, { idle, failures: 0 }, now)
        return idle < MOST_IN_A_ROW ? 'went-on' : this.ask(goal.id, 'no-progress', `I worked on this ${idle} times in a row and found nothing new. The last time I wrote: ${report.text}`, now)
      }
    }
  }

  private judge(goalId: string, verdict: GoalVerdict): void {
    const open = this.open.get(goalId)
    if (open !== undefined) this.worker?.judged?.(open.sessionId, verdict)
  }

  private hasAnswer(goalId: string): boolean {
    const events = this.store.events(goalId, 100)
    return events.slice(events.findLastIndex(event => event.kind === 'began') + 1).filter(event => event.kind === 'answer').length > (this.open.get(goalId)?.heard ?? 0)
  }

  /** Somebody who didn't do the work looks whether it is done. */
  private async check(goal: Goal, claim: string, steps: readonly GoalStep[]): Promise<GoalOutcome> {
    const { store } = this
    const open = this.open.get(goal.id)
    if (this.worker === undefined || open === undefined) return 'let-go'
    store.note(goal.id, 'claimed', claim)
    const words = checkMessage(goal, claim, steps.slice(-KEPT_STEPS))
    const look = (message: string, maxSteps: number): Promise<string> => this.worker?.turn({
      goalId: goal.id, sessionId: `goal:${goal.id}:check:${goal.turns}`, message, words, about: goal.wish, maxSteps, onlyReads: true, isRepair: false, ...(goal.helper ? { helper: goal.helper } : {}), ...limitOf(goal), signal: open.controller.signal, onStep: () => { this.stopWhenOver(goal.id) },
    }) ?? Promise.resolve('')
    let verdict: Verdict | undefined
    try {
      verdict = readVerdict(await look(words, CHECK_STEPS)) ?? readVerdict(await look(NO_VERDICT, 1))
    } catch (error) {
      if (this.isStopping || GOES_OFF.test(String(error))) return 'cut-off'
      return this.brokeOff(open, error instanceof Error ? error : new Error(String(error)), false)
    }
    if (this.isStopping) return 'cut-off'
    const receipt = verdict?.is === 'met' ? await checkFiles(this.worker, goal, open.report ?? { state: 'done', text: claim }, verdict.why, steps, store.changes.outputs(goal.id)) : undefined
    if (this.isStopping) return 'cut-off'
    const now = Date.now()
    const { status, refused } = store.need(goal.id)
    if (status !== 'active' || open.controller.signal.aborted) return 'let-go'
    verdict ??= { is: 'not-yet', why: 'The second look ended without an answer.' }
    if (verdict.is !== 'met') store.note(goal.id, 'refused', verdict.why)
    // What they added meanwhile isn't in it yet.
    if (this.hasAnswer(goal.id)) return 'went-on'
    if (verdict.is === 'met' && receipt !== undefined) {
      if (receipt.missing.length > 0) {
        const why = /\p{Script=Han}/u.test(goal.wish)
          ? `${receipt.files.length === 0 ? '待核实' : '部分完成'}。这些文件尚未核实：${receipt.missing.join('、')}。`
          : `${receipt.files.length === 0 ? 'Not verified' : 'Partly done'}. I could not verify these files: ${receipt.missing.join(', ')}.`
        store.note(goal.id, 'refused', why)
        store.change(goal.id, { receipt })
        return this.ask(goal.id, 'unverified', why, now)
      }
      const done = store.change(goal.id, { status: 'done', result: claim, receipt, idle: 0, failures: 0 }, now)
      this.judge(goal.id, 'met')
      store.note(goal.id, 'status', `done: ${verdict.why}`)
      this.options.ended(done)
      await this.options.tell({ goal: done, is: 'done' })
      return 'done'
    }
    if (verdict.is === 'not-yet') this.judge(goal.id, 'not-yet')
    if (verdict.is === 'impossible') return this.ask(goal.id, 'stuck', `It looks as if this can't be done: ${verdict.why}`, now)
    store.change(goal.id, { refused: refused + 1, failures: 0 }, now)
    return refused + 1 < MOST_IN_A_ROW ? 'went-on' : this.ask(goal.id, 'not-convinced', `I think it is done: ${claim}\nBut looking it over once more says: ${verdict.why}`, now)
  }

  private async ask(goalId: string, question: GoalQuestion, why: string, now: number): Promise<GoalOutcome> {
    const goal = this.store.change(goalId, { status: 'asking', question, why }, now)
    this.store.note(goalId, 'status', `asks (${question}): ${why}`, now)
    await this.options.tell({ goal, is: 'asks' })
    return 'asks'
  }

  /** A break in the connection or a full provider is no question for the owner. Their stop is an answer. */
  private async brokeOff({ goalId, controller }: OpenTurn, error: Error, hasNew: boolean): Promise<GoalOutcome> {
    const { store } = this
    const goal = store.need(goalId)
    // Whoever stopped it from here has said already how it goes on. Since then the owner may have said "go on" again.
    const isOurs = controller.signal.aborted
    if (goal.status !== 'active' || (isOurs && !isOver(goal))) return 'let-go'
    if (isOurs) return this.ask(goalId, 'limit', overWords(goal), Date.now())
    if (error instanceof NyxError) {
      if (error.code === 'GOAL_BUDGET_EXCEEDED') return this.ask(goalId, 'limit', error.message, Date.now())
      if (error.code === 'MODEL_BUDGET_EXCEEDED' || error.code === 'MODEL_PRICE_UNKNOWN') return this.ask(goalId, 'budget', error.message, Date.now())
    }
    if (error.message.startsWith('Stopped by the owner')) {
      store.change(goalId, { status: 'paused', why: '' })
      store.note(goalId, 'status', 'paused: the owner stopped the turn')
      return 'let-go'
    }
    if (!this.isReady) return 'cut-off'
    // It did something new before that, so it is no try for nothing.
    const failures = hasNew ? 1 : goal.failures + 1
    store.change(goalId, { failures })
    if (failures >= MOST_IN_A_ROW) return this.ask(goalId, 'failing', error.message, Date.now())
    store.change(goalId, { waitUntil: Date.now() + (RETRY_MS[failures - 1] ?? 0) })
    return 'broke-off'
  }

  /** Everything that a goal uses goes through here: its turns, the second look, and all helpers of both. */
  noteCost(goalId: string, usd: number, isHelper: boolean): void {
    this.store.addCost(goalId, usd)
    if (isHelper) this.stopWhenOver(goalId)
  }

  /** Between two steps, so that her last words still count when they were the last ones. */
  private stopWhenOver(goalId: string): void {
    if (isOver(this.store.need(goalId), true)) this.open.get(goalId)?.controller.abort(new Error('This goal has used all that it may take.'))
  }

  /** She says how the turn ended. The notes are kept at once, so that a restart loses nothing. */
  report(sessionId: string, report: GoalReport, notes: string | undefined): Goal {
    const open = [...this.open.values()].find(turn => turn.sessionId === sessionId)
    if (open === undefined || open.controller.signal.aborted) throw new Error('This works only while you work on a goal in the background. In a chat, tell the owner how it stands, or use goal_answer for what they decide.')
    const link = (text: string): string => this.worker?.link?.(sessionId, text) ?? text
    open.report = { ...report, text: link(report.text) }
    return this.store.change(open.goalId, notes === undefined ? {} : { notes: link(notes) })
  }

  noteQuestion(sessionId: string, code: string): boolean {
    const open = this.open.get(goalOf(sessionId) ?? '')
    open?.questions.add(code)
    return open !== undefined
  }

  noteAnswer(code: string): void { for (const turn of this.open.values()) turn.questions.delete(code) }

  // What the owner decides.

  /** What the turn at work did last. Nothing while none is. */
  doing(goalId: string): readonly string[] {
    const open = this.open.get(goalId)
    return open === undefined ? [] : this.worker?.doing?.(goalId, open.sessionId) ?? []
  }

  /** An amendment can arrive from an old tab. It must never raise a ceiling or wake paused work. */
  answer(goalId: string, words: string, from?: string, amendOnly = false): Goal {
    const goal = this.store.need(goalId)
    if (goal.status === 'done' || goal.status === 'dropped') throw new Error('This goal is done. Ask for a revision or start another one.')
    if (amendOnly && words.trim() === '') throw new Error('Write what you want to add.')
    const open = this.open.get(goalId)
    const blocked = goal.question === 'delivery' || isOver(goal, open !== undefined) || (words !== '' && (goal.question === 'limit' || goal.question === 'budget'))
    const resume = !amendOnly && !blocked
    const updated = this.store.decide(goalId, goal.revision, () => {
      if (words !== '' || resume) this.store.note(goalId, 'answer', words)
      return this.store.change(goalId, {
        ...(resume ? { status: 'active', question: '', why: '', waitUntil: 0, idle: 0, refused: 0, failures: 0 } : {}),
        ...(words === '' ? {} : { wish: `${goal.wish}\nThe owner added: ${words}` }),
      })
    })
    this.checking.get(goalId)?.abort()
    if (open !== undefined && goal.status === 'active' && words !== '' && !open.controller.signal.aborted) {
      if (open.questions.size > 0) {
        // A pending approval belongs to the old instructions. Abort also withdraws it from other devices.
        open.controller.abort(new Error('The owner changed the instructions.'))
      } else {
        this.worker?.say?.({ sessionId: open.sessionId, text: words, ...(from === undefined ? {} : { from }), read: () => {
          open.heard += 1
          open.report = undefined
        } })
      }
    }
    return updated
  }

  checked(id: string, revision: number, words: string, resolution: Resolution = 'hold'): Goal {
    return this.store.decide(id, revision, goal => {
      if (goal.status !== 'asking' || goal.question !== 'delivery') throw new Error('There is no missing receipt to review.')
      if (resolution !== 'applied' && resolution !== 'retry') {
        if (words.trim()) this.store.note(id, 'answer', words)
        return this.store.change(id, {})
      }
      // Before structured decisions there was no review table. Reconstruct the original pending calls,
      // never a retry grant, before accepting an explicit confirmation on a pre-upgrade goal.
      if (!this.store.reviews.pending(id)) {
        if (resolution === 'retry') throw new Error('This operation cannot be safely retried.')
        const items = this.store.unfinished(id).filter(event => event.kind === 'began').flatMap(({ text }) =>
          (this.worker?.takeUp(id, text) ?? []).filter(step => step.unknownDelivery || step.uncertainChange).map(step => ({ sessionId: text, step, checked: false })))
        if (!items.length) throw new Error('Cannot identify the interrupted steps. Leave this goal paused.')
        this.store.reviews.remember(id, items)
      }
      if (resolution === 'retry' && !this.canRetry(id)) throw new Error('This operation cannot be safely retried.')
      const blocked = isOver(goal)
      this.store.reviews.resolve(id, resolution)
      this.store.changes.releaseUnconfirmed(id)
      this.store.note(id, 'resolution', resolution)
      if (words.trim()) this.store.note(id, 'answer', words)
      return this.store.change(id, {
        wish: `${goal.wish}\n${REVIEWED[resolution]}${words.trim() ? '\nThe owner added: ' + words : ''}`,
        status: blocked ? 'asking' : 'active', question: blocked ? 'limit' : '', why: blocked ? overWords(goal) : '',
        waitUntil: 0, failures: 0, idle: 0,
      })
    })
  }

  /** Updating a limit and continuing are two different owner actions. */
  setLimit(goalId: string, limitUsd: number | null, revision: number, limitTurns?: number, heldUsd = 0): Goal {
    if (limitUsd !== null && (!Number.isFinite(limitUsd) || limitUsd <= 0)) throw new Error('Write the limit as a number above 0.')
    if (limitTurns !== undefined && (!Number.isSafeInteger(limitTurns) || limitTurns < 0)) throw new Error('Write a positive whole number of turns.')
    return this.store.decide(goalId, revision, goal => {
      if (goal.status === 'done' || goal.status === 'dropped') throw new Error('This goal has ended.')
      const limits = { limitUsd: limitUsd ?? 0, limitTurns: limitTurns ?? goal.limitTurns }
      if ((limitUsd !== null && limitUsd < goal.usedUsd + heldUsd) || (limits.limitTurns > 0 && limits.limitTurns < goal.turns)) {
        throw new Error(/\p{Script=Han}/u.test(goal.wish)
          ? '新上限不能低于已使用和待结算的金额或已开始的轮数。可先暂停任务。'
          : 'The new limits must cover the amount spent and pending, and the turns already started. You can pause the goal.')
      }
      this.store.note(goalId, 'limits', `v${revision}: ${limitUsd === null ? 'no spending cap' : `$${limitUsd}`}, ${limits.limitTurns || 'unlimited'} turns`)
      const why = goal.question !== 'limit' ? goal.why : isOver({ ...goal, ...limits }) ? overWords({ ...goal, ...limits }) : /\p{Script=Han}/u.test(goal.wish) ? '已保存新上限。需要继续时，请选择继续。' : 'New limits saved. Choose Go on when you are ready.'
      return this.store.change(goalId, { ...limits, why })
    })
  }

  review(id: string, revision: number, decision: 'accept' | 'archive' | 'revise', words: string): Goal {
    return this.store.decide(id, revision, goal => {
      if (goal.status !== 'done' && goal.status !== 'dropped' && !(goal.question === 'unverified' && decision !== 'archive')) throw new Error('This goal has no result to review yet.')
      const now = Date.now()
      if (decision === 'revise') {
        if (!words.trim()) throw new Error('Say what needs to change.')
        if (this.store.unfinished(id).length) this.store.note(id, 'ended', '')
        this.store.changes.clear(id)
        this.store.note(id, 'answer', words, now)
        const blocked = isOver(goal)
        return this.store.change(id, {
          wish: `${goal.wish}\nThe owner added: ${words}`, result: '', receipt: null, acceptedAt: 0, archivedAt: 0,
          status: blocked ? 'asking' : 'active', question: blocked ? 'limit' : '', why: blocked ? overWords(goal) : '',
          idle: 0, refused: 0, failures: 0, waitUntil: 0,
        }, now)
      }
      this.store.note(id, 'status', decision, now)
      if (decision === 'archive') return this.store.change(id, { archivedAt: now }, now)
      if (goal.status === 'dropped') throw new Error('There is no result to accept.')
      return this.store.change(id, { status: 'done', acceptedAt: now, question: '', why: '', result: goal.result || goal.why }, now)
    })
  }

  pause(goalId: string): Goal { return this.end(goalId, 'paused', 'Put aside by the owner.') }
  drop(goalId: string): Goal { return this.end(goalId, 'dropped', 'Given up by the owner.') }
  /** The owner says that it is done, and needs no second look for that. */
  finish(goalId: string): Goal { return this.end(goalId, 'done', 'The owner says that it is done.') }

  private end(goalId: string, status: 'paused' | 'dropped' | 'done', why: string): Goal {
    const known = this.store.need(goalId)
    if (known.status === 'done') throw new Error('This goal is done.')
    if (status === 'paused' && known.question === 'delivery') return known
    if (status === 'done' && (known.question === 'delivery' || this.store.reviews.pending(goalId))) throw new Error('Resolve the interrupted steps first.')
    const goal = this.store.change(goalId, { status, question: '', why: '', ...(status === 'done' ? { acceptedAt: Date.now() } : {}), ...(status === 'done' && known.result === '' ? { result: known.why || known.notes.slice(0, 600) } : {}) })
    this.store.note(goalId, 'status', `${status}: ${why}`)
    this.open.get(goalId)?.controller.abort(new Error('Stopped by the owner.'))
    this.checking.get(goalId)?.abort()
    if (status !== 'paused') this.options.ended(goal)
    return goal
  }
}

/** Whoever started it was limited to these tools, so the work is too. */
const limitOf = ({ tools }: Goal): { readonly tools?: ReadonlySet<string> } => tools === '' ? {} : { tools: new Set(tools.split(',')) }

/** Which goal a conversation belongs to: a turn, a second look, or a helper of one. */
export const goalOf = (sessionId: string): string | undefined => /^goal:([^:]+):/.exec(sessionId)?.[1]

const isOver = (goal: Goal, onlyMoney = false): boolean => (goal.limitUsd > 0 && goal.usedUsd >= goal.limitUsd) || (!onlyMoney && goal.limitTurns > 0 && goal.turns >= goal.limitTurns)
function overWords(goal: Goal): string {
  if (!goal.limitUsd) return /\p{Script=Han}/u.test(goal.wish)
    ? `任务已运行 ${goal.turns} 轮。请调整轮数上限后再继续。${goal.notes.slice(0, 600)}`
    : `This task reached its turn limit (${goal.turns} turns). Raise the turn limit before continuing. ${goal.notes.slice(0, 600)}`
  if (!goal.limitTurns) return /\p{Script=Han}/u.test(goal.wish)
    ? `这项任务已用 $${goal.usedUsd.toFixed(4)}，达到你设置的 $${goal.limitUsd} 上限。请先调整花费上限。`
    : `This task used $${goal.usedUsd.toFixed(4)} of your $${goal.limitUsd} spending limit. Adjust the limit to continue.`
  const spent = `$${goal.usedUsd.toFixed(4)} of $${goal.limitUsd}, ${goal.turns} of ${goal.limitTurns} turns`
  if (/\p{Script=Han}/u.test(goal.wish)) return `任务已达上限。已用 $${goal.usedUsd.toFixed(4)}/$${goal.limitUsd}，${goal.turns}/${goal.limitTurns} 轮。请单独调整上限后再继续。${goal.notes.slice(0, 600)}`
  return `This goal reached its limit (${spent}). Change the limit separately before continuing. ${goal.notes.slice(0, 600)}`
}

/** What she did after she wrote her notes, or without writing any. Nothing else would tell the next turn. */
const afterNotes = (steps: readonly GoalStep[]): readonly GoalStep[] =>
  steps.slice(steps.findLastIndex(({ tool, input, ok }) => ok && tool === 'goal_update' && input.includes('"notes":')) + 1).filter(({ tool }) => !NO_PROGRESS.test(tool))

function fingerprint({ tool, output }: GoalStep): string {
  // Clocks and durations change in every answer and are nothing new.
  const same = output.replace(/\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?|"?(?:durationMs|ms|at|updatedAt|createdAt)"?\s*:\s*"?[\d.TZ:-]+"?/g, '')
  return createHash('sha256').update(`${tool}\n${same}`).digest('base64url').slice(0, 22)
}
