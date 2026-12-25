/**
 * Works on the goals while the owner does something else. The model does the work, and this decides by itself, in code,
 * when a goal goes on, waits, ends or needs the owner. So no answer of a model keeps her busy without end.
 * @module @nyx-os/goals/work
 */

import { createHash } from 'node:crypto'
import type { GoalChange, GoalStore } from './store.ts'
import type { Goal, GoalQuestion, GoalReport, GoalStep, GoalWorker } from './types.ts'
import { NO_REPORT, checkMessage, readVerdict, turnMessage } from './words.ts'

/** So many turns in a row may bring nothing new, claims be refused, or tries break off, before the owner is asked. */
const MOST_IN_A_ROW = 3
const RETRY_MS = [60_000, 300_000] as const
const MOST_AT_ONCE = 3
const TURN_STEPS = 30
const CHECK_STEPS = 8
const KEPT_STEPS = 12
/** The turn broke off because Nyx stops or starts again. */
const GOES_OFF = /Nyx is shutting down/
/** Steps that say nothing about how far the work is. */
const NO_PROGRESS = /^(?:goal_|tool_search$|skill_read$)/

export type GoalOutcome = 'went-on' | 'waits' | 'asks' | 'done' | 'broke-off' | 'cut-off' | 'let-go'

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

  /** The most important goal that can go on now. Among equals, the one that waited longest. */
  next(now: number): Goal | undefined {
    const mayStart = this.open.size < MOST_AT_ONCE && [...this.open.values()].every(turn => turn.questions.size > 0)
    if (!mayStart || this.worker === undefined || this.isStopping) return undefined
    return this.store.list()
      .filter(goal => (goal.status === 'active' || goal.status === 'waiting') && goal.waitUntil <= now && !this.open.has(goal.id))
      .sort((a, b) => b.priority - a.priority || a.workedAt - b.workedAt || a.createdAt - b.createdAt)[0]
  }

  /** One turn for one goal. */
  async turn(goalId: string, now: number): Promise<GoalOutcome> {
    const { worker, store } = this
    if (worker === undefined) throw new Error('Nobody is there to work on goals.')
    const before = store.need(goalId)
    if (before.usedUsd >= before.limitUsd || before.turns >= before.limitTurns) {
      const used = before.turns >= before.limitTurns ? `${before.turns} turns` : `$${before.usedUsd.toFixed(2)}`
      return this.ask(goalId, 'limit', `I have used ${used} for this, which is all that it may take. This is how far it is: ${before.notes === '' ? 'no notes' : before.notes.slice(0, 600)}`, now)
    }

    const events = store.events(goalId, 30)
    const lastBegan = events.findLast(event => event.kind === 'began')
    const isCutOff = lastBegan !== undefined && !events.some(event => event.kind === 'ended' && event.n > lastBegan.n)
    const message = turnMessage({ goal: before, events, cutOff: isCutOff ? worker.stepsOf(lastBegan.text) : undefined })
    const open: OpenTurn = { goalId, sessionId: `goal:${goalId}:turn:${before.turns + 1}`, controller: new AbortController(), questions: new Set(), report: undefined }
    this.open.set(goalId, open)
    store.note(goalId, 'began', open.sessionId, now)
    store.change(goalId, { status: 'active', why: '', waitUntil: 0, turns: before.turns + 1, workedAt: now }, now)

    const steps: GoalStep[] = []
    let hasNew = false
    const onStep = (step: GoalStep): void => {
      steps.push(step)
      if (step.ok && !NO_PROGRESS.test(step.tool) && store.isNew(goalId, fingerprint(step))) hasNew = true
    }
    const ask = (text: string, maxSteps: number): Promise<string> => worker.turn({ goalId, sessionId: open.sessionId, message: text, words: message, maxSteps, onlyReads: false, signal: open.controller.signal, onStep })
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
      store.change(goalId, { failures: 0 }, now2)
      return await this.settle(goal, report, { steps, hasNew }, now2)
    } catch (error) {
      // It starts again with the next start of Nyx, and hears what was cut off.
      if (this.isStopping || GOES_OFF.test(String(error))) return 'cut-off'
      return await this.brokeOff(goalId, error instanceof Error ? error : new Error(String(error)), hasNew)
    } finally {
      this.open.delete(goalId)
    }
  }

  private async settle(goal: Goal, report: GoalReport, { steps, hasNew }: { readonly steps: readonly GoalStep[], readonly hasNew: boolean }, now: number): Promise<GoalOutcome> {
    const { store } = this
    switch (report.state) {
      case 'done': return this.check(goal, report.text, steps, now)
      case 'stuck': return this.ask(goal.id, 'stuck', report.text, now)
      case 'waiting':
        store.change(goal.id, { status: 'waiting', why: report.text, waitUntil: now + (report.waitMinutes ?? 60) * 60_000, idle: 0 }, now)
        return 'waits'
      case 'working': {
        const idle = hasNew ? 0 : goal.idle + 1
        store.change(goal.id, { idle }, now)
        return idle < MOST_IN_A_ROW ? 'went-on' : this.ask(goal.id, 'no-progress', `I worked on this ${idle} times in a row and found nothing new. The last time I wrote: ${report.text}`, now)
      }
    }
  }

  /** Somebody who didn't do the work looks whether it is done. */
  private async check(goal: Goal, claim: string, steps: readonly GoalStep[], now: number): Promise<GoalOutcome> {
    const { store } = this
    let said = ''
    const message = checkMessage(goal, claim, steps.slice(-KEPT_STEPS))
    try {
      said = await this.worker?.turn({
        goalId: goal.id, sessionId: `goal:${goal.id}:check:${goal.turns}`, message, words: message, maxSteps: CHECK_STEPS, onlyReads: true,
        signal: this.open.get(goal.id)?.controller.signal ?? new AbortController().signal, onStep: () => undefined,
      }) ?? ''
    } catch (error) {
      if (this.isStopping || GOES_OFF.test(String(error))) return 'cut-off'
      return this.brokeOff(goal.id, error instanceof Error ? error : new Error(String(error)), true)
    }
    if (this.isStopping) return 'cut-off'
    if (store.need(goal.id).status !== 'active') return 'let-go'
    const verdict = readVerdict(said) ?? { is: 'not-yet' as const, why: 'The second look ended without an answer.' }
    if (verdict.is === 'met') {
      const done = store.change(goal.id, { status: 'done', result: claim, idle: 0 })
      store.note(goal.id, 'status', `done: ${verdict.why}`)
      this.options.ended(done)
      await this.options.tell({ goal: done, is: 'done' })
      return 'done'
    }
    store.note(goal.id, 'refused', verdict.why)
    if (verdict.is === 'impossible') return this.ask(goal.id, 'stuck', `It looks as if this can't be done: ${verdict.why}`, now)
    const refused = goal.refused + 1
    store.change(goal.id, { refused })
    return refused < MOST_IN_A_ROW ? 'went-on' : this.ask(goal.id, 'not-convinced', `I think it is done: ${claim}\nBut looking it over once more says: ${verdict.why}`, now)
  }

  private async ask(goalId: string, question: GoalQuestion, why: string, now: number): Promise<GoalOutcome> {
    const goal = this.store.change(goalId, { status: 'asking', question, why }, now)
    this.store.note(goalId, 'status', `asks (${question}): ${why}`, now)
    await this.options.tell({ goal, is: 'asks' })
    return 'asks'
  }

  /** A break in the connection or a full provider is no question for the owner. Their stop is an answer. */
  private async brokeOff(goalId: string, error: Error, hasNew: boolean): Promise<GoalOutcome> {
    const { store } = this
    const goal = store.need(goalId)
    if (goal.status !== 'active') return 'let-go'
    if (error.message.startsWith('Stopped by the owner')) {
      store.note(goalId, 'ended', '')
      store.change(goalId, { status: 'paused', why: '' })
      store.note(goalId, 'status', 'paused: the owner stopped the turn')
      return 'let-go'
    }
    // It did something new before that, so it is no try for nothing.
    const failures = hasNew ? 1 : goal.failures + 1
    store.change(goalId, { failures })
    if (failures >= MOST_IN_A_ROW) return this.ask(goalId, 'failing', error.message, Date.now())
    store.change(goalId, { waitUntil: Date.now() + (RETRY_MS[failures - 1] ?? 0) })
    return 'broke-off'
  }

  /** She says how the turn ended. The notes are kept at once, so that a restart loses nothing. */
  report(sessionId: string, report: GoalReport, notes: string | undefined): Goal {
    const open = [...this.open.values()].find(turn => turn.sessionId === sessionId)
    if (open === undefined) throw new Error('This works only while you work on a goal in the background. In a chat, tell the owner how it stands, or use goal_answer for what they decide.')
    open.report = report
    return this.store.change(open.goalId, notes === undefined ? {} : { notes })
  }

  noteQuestion(sessionId: string, code: string): boolean {
    const open = [...this.open.values()].find(turn => sessionId === turn.sessionId || sessionId.startsWith(`${turn.sessionId}:`))
    open?.questions.add(code)
    return open !== undefined
  }

  noteAnswer(code: string): void { for (const turn of this.open.values()) turn.questions.delete(code) }

  // What the owner decides.

  /** Go on. After a limit it may take as much again, because the owner said so. */
  answer(goalId: string, words: string, limits: { readonly limitUsd: number, readonly limitTurns: number }): Goal {
    const goal = this.store.need(goalId)
    if (goal.status === 'done') throw new Error('This goal is done. For more, start a new one.')
    const more: GoalChange = goal.question === 'limit' ? { limitUsd: goal.usedUsd + limits.limitUsd, limitTurns: goal.turns + limits.limitTurns } : {}
    this.store.note(goalId, 'answer', words)
    return this.store.change(goalId, {
      ...more, status: 'active', question: '', why: '', waitUntil: 0, idle: 0, refused: 0, failures: 0,
      ...(words === '' ? {} : { wish: `${goal.wish}\nThe owner added: ${words}` }),
    })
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

function fingerprint({ tool, output }: GoalStep): string {
  // Clocks and durations change in every answer and are nothing new.
  const same = output.replace(/\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?|"?(?:durationMs|ms|at|updatedAt|createdAt)"?\s*:\s*"?[\d.TZ:-]+"?/g, '')
  return createHash('sha256').update(`${tool}\n${same}`).digest('base64url').slice(0, 22)
}
