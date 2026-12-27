/**
 * Works on the goals while the owner does something else. The model does the work, and this decides by itself, in code,
 * when a goal goes on, waits, ends or needs the owner. So no answer of a model keeps her busy without end.
 * @module @nyx-os/agent/goals/work
 */

import { createHash } from 'node:crypto'
import type { GoalChange, GoalStore } from './store.ts'
import type { Goal, GoalQuestion, GoalReport, GoalStep, GoalVerdict, GoalWorker } from './types.ts'
import { NO_REPORT, NO_VERDICT, aboutTurn, checkMessage, readVerdict, sinceLastTurn, turnMessage, type Verdict } from './words.ts'

/** So many turns in a row may bring nothing new, claims be refused, or tries break off, before the owner is asked. */
const MOST_IN_A_ROW = 3
const RETRY_MS = [60_000, 300_000] as const
/** So many goals are worked on side by side. One that waits for a yes doesn't count. */
const MOST_AT_ONCE = 3
const TURN_STEPS = 30
const CHECK_STEPS = 8
const KEPT_STEPS = 12
/** The turn broke off because Nyx stops or starts again. */
const GOES_OFF = /Nyx is shutting down/
/** Steps that say nothing about how far the work is. */
const NO_PROGRESS = /^(?:goal_|tool_search$|skill_read$|context_fold$)/

export type GoalOutcome = 'went-on' | 'waits' | 'asks' | 'done' | 'broke-off' | 'cut-off' | 'let-go'

/** What a goal may use unless the owner says otherwise, and by how much more a "go on" lifts that. */
export const USUAL_LIMITS = { limitUsd: 3, limitTurns: 40 } as const

export interface GoalNews {
  readonly goal: Goal
  readonly is: 'done' | 'asks'
}

interface OpenTurn {
  readonly goalId: string
  readonly sessionId: string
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

  constructor(options: GoalWorkOptions) {
    this.options = options
    this.store = options.store
  }

  isWorkingOn(goalId: string): boolean { return this.open.has(goalId) }
  /** False while the money for today is used up. That is no fault of a goal, and passes by itself. */
  private get isReady(): boolean { return this.worker?.isReady?.() !== false }

  /** The most important goal that can go on now. Among equals, the one that waited longest. */
  next(now: number): Goal | undefined {
    const mayStart = [...this.open.values()].filter(turn => turn.questions.size === 0).length < MOST_AT_ONCE
    if (!mayStart || this.worker === undefined || this.isStopping || !this.isReady) return undefined
    return this.store.list()
      .filter(goal => (goal.status === 'active' || goal.status === 'waiting') && goal.waitUntil <= now && !this.open.has(goal.id))
      .sort((a, b) => b.priority - a.priority || a.workedAt - b.workedAt || a.createdAt - b.createdAt)[0]
  }

  /** One turn for one goal. */
  async turn(goalId: string, now: number): Promise<GoalOutcome> {
    const { worker, store } = this
    if (worker === undefined) throw new Error('Nobody is there to work on goals.')
    const before = store.need(goalId)
    if (isOver(before)) return this.ask(goalId, 'limit', overWords(before), now)

    const events = store.events(goalId, 60)
    const since = sinceLastTurn(events)
    const isRepair = before.idle > 0 || since.some(event => event.kind === 'refused')
    // Several in a row can be cut off, and the last of them may not have got to anything.
    const cutOff = since.filter(event => event.kind === 'began')
    const whole = events.slice(0, events.length - since.length).findLast(event => event.kind === 'began')
    const known = {
      goal: before, events,
      unsaid: whole === undefined ? [] : afterNotes(worker.takeUp(goalId, whole.text)),
      cutOff: cutOff.length === 0 ? undefined : cutOff.flatMap(({ text }) => worker.takeUp(goalId, text)),
    }
    const message = turnMessage(known)
    const about = aboutTurn(known)
    const open: OpenTurn = { goalId, sessionId: `goal:${goalId}:turn:${before.turns + 1}`, controller: new AbortController(), questions: new Set(), heard: 0, report: undefined }
    this.open.set(goalId, open)
    store.note(goalId, 'began', open.sessionId, now)
    store.change(goalId, { status: 'active', why: '', waitUntil: 0, turns: before.turns + 1, workedAt: now }, now)

    const steps: GoalStep[] = []
    let hasNew = false
    const onStep = (step: GoalStep): void => {
      steps.push(step)
      if (step.ok && !NO_PROGRESS.test(step.tool) && store.isNew(goalId, fingerprint(step))) hasNew = true
      if (open.report === undefined) this.stopWhenOver(goalId)
    }
    const ask = (text: string, maxSteps: number): Promise<string> => worker.turn({ goalId, sessionId: open.sessionId, message: text, words: message, about, maxSteps, onlyReads: false, isRepair, ...(before.helper === '' ? {} : { helper: before.helper }), ...limitOf(before), signal: open.controller.signal, onStep })
    try {
      let said = await ask(message, TURN_STEPS)
      if (open.report === undefined) said = await ask(NO_REPORT, 6) || said
      if (this.isStopping) return 'cut-off'
      store.note(goalId, 'ended', '')
      const now2 = Date.now()
      const goal = store.need(goalId)
      // The owner gave it up or put it aside meanwhile, and their word counts.
      if (goal.status !== 'active') return 'let-go'
      const report: GoalReport = open.report ?? { state: 'working', text: said.slice(0, 600) }
      store.note(goalId, 'turn', report.text === '' ? said.slice(0, 600) : report.text, now2)
      // They added something that this turn didn't get to read, so the next one begins with that, whatever this one says.
      if (this.hasAnswer(goalId)) return 'went-on'
      return await this.settle(goal, report, { steps, hasNew }, now2)
    } catch (error) {
      // It starts again with the next start of Nyx, and hears what was cut off.
      if (this.isStopping || GOES_OFF.test(String(error))) return 'cut-off'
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
      goalId: goal.id, sessionId: `goal:${goal.id}:check:${goal.turns}`, message, words, about: goal.wish, maxSteps, onlyReads: true, isRepair: false, ...limitOf(goal), signal: open.controller.signal, onStep: () => { this.stopWhenOver(goal.id) },
    }) ?? Promise.resolve('')
    let verdict: Verdict | undefined
    try {
      verdict = readVerdict(await look(words, CHECK_STEPS)) ?? readVerdict(await look(NO_VERDICT, 1))
    } catch (error) {
      if (this.isStopping || GOES_OFF.test(String(error))) return 'cut-off'
      return this.brokeOff(open, error instanceof Error ? error : new Error(String(error)), false)
    }
    if (this.isStopping) return 'cut-off'
    if (verdict?.is === 'met' || verdict?.is === 'not-yet') this.judge(goal.id, verdict.is)
    const now = Date.now()
    const { status, refused } = store.need(goal.id)
    if (status !== 'active') return 'let-go'
    verdict ??= { is: 'not-yet', why: 'The second look ended without an answer.' }
    if (verdict.is !== 'met') store.note(goal.id, 'refused', verdict.why)
    // What they added meanwhile isn't in it yet.
    if (this.hasAnswer(goal.id)) return 'went-on'
    if (verdict.is === 'met') {
      const done = store.change(goal.id, { status: 'done', result: claim, idle: 0, failures: 0 }, now)
      store.note(goal.id, 'status', `done: ${verdict.why}`)
      this.options.ended(done)
      await this.options.tell({ goal: done, is: 'done' })
      return 'done'
    }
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
    if (open === undefined) throw new Error('This works only while you work on a goal in the background. In a chat, tell the owner how it stands, or use goal_answer for what they decide.')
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

  /** Go on. After a limit it may take as much again, because the owner said so. A turn at work hears it before its next step. */
  answer(goalId: string, words: string, from?: string): Goal {
    const goal = this.store.need(goalId)
    if (goal.status === 'done') throw new Error('This goal is done. For more, start a new one.')
    const more: GoalChange = goal.question === 'limit' ? moreFor(goal) : {}
    this.store.note(goalId, 'answer', words)
    const open = this.open.get(goalId)
    if (open !== undefined && goal.status === 'active' && words !== '' && !open.controller.signal.aborted) {
      this.worker?.say?.({ sessionId: open.sessionId, text: words, ...(from === undefined ? {} : { from }), read: () => {
        open.heard += 1
        // What she said about the end before she read this counts no more.
        open.report = undefined
      } })
    }
    return this.store.change(goalId, {
      ...more, status: 'active', question: '', why: '', waitUntil: 0, idle: 0, refused: 0, failures: 0,
      ...(words === '' ? {} : { wish: `${goal.wish}\nThe owner added: ${words}` }),
    })
  }

  /** Only the owner lifts a limit, in the app. When that was all that the goal waited for, it goes on. */
  setLimit(goalId: string, limitUsd: number): Goal {
    if (!Number.isFinite(limitUsd) || limitUsd <= 0) throw new Error('Write the limit as a number above 0.')
    this.store.need(goalId)
    this.store.note(goalId, 'limits', `$${limitUsd.toFixed(2)}`)
    const goal = this.store.change(goalId, { limitUsd })
    if (goal.status !== 'asking' || goal.question !== 'limit') return goal
    return this.store.change(goalId, isOver(goal) ? { why: overWords(goal) } : { status: 'active', question: '', why: '', waitUntil: 0 })
  }

  pause(goalId: string): Goal { return this.end(goalId, 'paused', 'Put aside by the owner.') }
  drop(goalId: string): Goal { return this.end(goalId, 'dropped', 'Given up by the owner.') }
  /** The owner says that it is done, and needs no second look for that. */
  finish(goalId: string): Goal { return this.end(goalId, 'done', 'The owner says that it is done.') }

  private end(goalId: string, status: 'paused' | 'dropped' | 'done', why: string): Goal {
    const known = this.store.need(goalId)
    const goal = this.store.change(goalId, { status, question: '', why: '', ...(status === 'done' && known.result === '' ? { result: known.why || known.notes.slice(0, 600) } : {}) })
    this.store.note(goalId, 'status', `${status}: ${why}`)
    this.open.get(goalId)?.controller.abort(new Error('Stopped by the owner.'))
    if (status !== 'paused') this.options.ended(goal)
    return goal
  }
}

/** Whoever started it was limited to these tools, so the work is too. */
const limitOf = ({ tools }: Goal): { readonly tools?: ReadonlySet<string> } => tools === '' ? {} : { tools: new Set(tools.split(',')) }

/** Which goal a conversation belongs to: a turn, a second look, or a helper of one. */
export const goalOf = (sessionId: string): string | undefined => /^goal:([^:]+):/.exec(sessionId)?.[1]

const isOver = (goal: Goal, onlyMoney = false): boolean => goal.usedUsd >= goal.limitUsd || (!onlyMoney && goal.turns >= goal.limitTurns)
/** As much again, but never more than the usual limit at once. */
const moreFor = (goal: Goal): { readonly limitUsd: number, readonly limitTurns: number } => goal.usedUsd >= goal.limitUsd
  ? { limitUsd: goal.usedUsd + Math.min(goal.limitUsd, USUAL_LIMITS.limitUsd), limitTurns: Math.max(goal.limitTurns, goal.turns + USUAL_LIMITS.limitTurns) }
  : { limitUsd: goal.limitUsd, limitTurns: goal.turns + USUAL_LIMITS.limitTurns }
function overWords(goal: Goal): string {
  const money = goal.usedUsd >= goal.limitUsd
  const more = moreFor(goal)
  return `I have used ${money ? `$${goal.usedUsd.toFixed(2)}` : `${goal.turns} turns`} for this, which is all that it may take. If I go on, it may take up to ${money ? `$${more.limitUsd.toFixed(2)}` : `${more.limitTurns} turns`} in all. This is how far it is: ${goal.notes === '' ? 'I have no notes yet.' : goal.notes.slice(0, 600)}`
}

/** What she did after she wrote her notes, or without writing any. Nothing else would tell the next turn. */
const afterNotes = (steps: readonly GoalStep[]): readonly GoalStep[] =>
  steps.slice(steps.findLastIndex(({ tool, input, ok }) => ok && tool === 'goal_update' && input.includes('"notes":')) + 1).filter(({ tool }) => !NO_PROGRESS.test(tool))

function fingerprint({ tool, output }: GoalStep): string {
  // Clocks and durations change in every answer and are nothing new.
  const same = output.replace(/\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?|"?(?:durationMs|ms|at|updatedAt|createdAt)"?\s*:\s*"?[\d.TZ:-]+"?/g, '')
  return createHash('sha256').update(`${tool}\n${same}`).digest('base64url').slice(0, 22)
}
