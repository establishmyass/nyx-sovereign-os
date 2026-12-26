/**
 * @nyx-os/agent/goals — What she works on in the background until it is done.
 * @module @nyx-os/agent/goals
 */

import { BaseNyxService, offerAbility, type AbilityRegistry, type Disposer, type NyxKernel, type NyxService, type SystemPromptRegistry, type ToolRegistry } from '@nyx-os/kernel'
import type { NyxPulseService } from '@nyx-os/pulse'
import { noteEnd, oldLessons, takeOver, type OldLesson } from './old-projects.ts'
import { GoalStore, isOpen } from './store.ts'
import { createGoalTools } from './tools.ts'
import type { Goal, GoalEvent, GoalReport, GoalWorker, NewGoal } from './types.ts'
import { GoalWork, USUAL_LIMITS, goalOf, type GoalNews, type GoalOutcome } from './work.ts'

export type * from './types.ts'
export type { GoalOutcome } from './work.ts'
export { isOpen } from './store.ts'

const MOST_OPEN = 20

export interface NyxGoalsOptions {
  readonly dbPath?: string
  /** The projects of earlier versions. */
  readonly oldProjectsPath?: string
  /** How often she looks whether something can go on. 0 for never. */
  readonly everyMs?: number
}

export class NyxGoalsService extends BaseNyxService {
  private readonly options: NyxGoalsOptions
  private readonly disposers: Disposer[] = []
  private kept: { readonly store: GoalStore, readonly work: GoalWork } | undefined
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(options: NyxGoalsOptions = {}) {
    super('goals')
    this.options = options
  }

  private get on(): { readonly store: GoalStore, readonly work: GoalWork } {
    if (this.kept === undefined) throw new Error('The goals are not there, because Nyx is not running.')
    return this.kept
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    const store = new GoalStore(this.options.dbPath ?? ':memory:')
    const { oldProjectsPath } = this.options
    const work = new GoalWork({
      store, tell: news => this.tell(news),
      // The old file is only a leftover. When it is damaged or locked, the goal is done all the same.
      ended: (goal) => { try { noteEnd(oldProjectsPath, store, goal.id, Date.now()) } catch { /* An older version would go on with it. */ } },
    })
    this.kept = { store, work }
    try {
      takeOver(oldProjectsPath, store, USUAL_LIMITS)
    } catch (error) {
      void kernel.get<NyxPulseService>('pulse')?.notify({ title: 'Your old projects could not be read', body: `The file with the projects of an earlier version is damaged (${oldProjectsPath}: ${error instanceof Error ? error.message : String(error)}). Goals work without it.`, urgency: 'normal', source: 'goals' })
    }

    this.disposers.push(
      // The setting of the owner still has the name from before.
      offerAbility(kernel, { id: 'projects', order: 85, name: 'Goals', about: 'Works on something bigger in the background until it is done, looks it over at the end, and tells you.', tools: /^goal_/, words: /\b(?:goals?|projects?|background|long job)\b|目标|项目|后台/ }),
      kernel.on<{ sessionId?: string, costUsd: number }>('router:usage', ({ sessionId, costUsd }) => { this.noteCost(sessionId, costUsd) }),
      kernel.on<{ sessionId: string, code: string }>('sentinel:approval-requested', ({ sessionId, code }) => { if (work.noteQuestion(sessionId, code)) this.soon() }),
      kernel.on<{ code: string }>('sentinel:approval-resolved', ({ code }) => { work.noteAnswer(code) }),
    )
    const prompts = kernel.get<SystemPromptRegistry>('prompts')
    if (prompts !== undefined) this.disposers.push(prompts.registerContext({ name: 'nyx:goals', order: 140, render: () => this.renderOpen() }))
    const tools = kernel.get<ToolRegistry>('tools')
    if (tools !== undefined) this.disposers.push(...createGoalTools(this).map(tool => tools.register(tool)))

    if ((this.options.everyMs ?? 0) > 0) {
      this.timer = setInterval(() => { void this.workOn() }, this.options.everyMs)
      this.timer.unref()
    }
  }

  override stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
    while (this.disposers.length > 0) this.disposers.pop()?.()
    if (this.kept !== undefined) this.kept.work.isStopping = true
    this.kept?.store.close()
    this.kept = undefined
    super.stop()
  }

  /** Who does the work. Without anybody, the goals wait. */
  setWorker(worker: GoalWorker | undefined): void { this.on.work.worker = worker }

  /** One turn for the goal that comes next, or for this one. */
  async workOnce(goalId?: string, now: number = Date.now()): Promise<{ readonly outcome: GoalOutcome | 'nothing-to-do' | 'switched-off', readonly goal?: Goal }> {
    const { store, work } = this.on
    if (this.kernelRef?.get<AbilityRegistry>('abilities')?.isOn('projects') === false) return { outcome: 'switched-off' }
    const next = work.next(now)
    const goal = goalId === undefined || next === undefined ? next : store.get(goalId)
    if (goal === undefined || (goal.status !== 'active' && goal.status !== 'waiting')) return { outcome: 'nothing-to-do' }
    const outcome = await work.turn(goal.id, now)
    this.kernelRef?.emit('goals:changed', { id: goal.id })
    return { outcome, ...(this.kept === undefined ? {} : { goal: store.need(goal.id) }) }
  }

  /** Go on, turn after turn, until nothing can go on right now. */
  private async workOn(): Promise<void> {
    try {
      while (this.timer !== undefined && (await this.workOnce()).goal !== undefined) { /* The next one. */ }
    } catch { /* The next look tries again. */ }
  }

  /** Something new begins now, and not at the next look. */
  private soon(): void { if (this.timer !== undefined) setTimeout(() => { void this.workOn() }, 50).unref() }

  begin({ title, wish, doneWhen = '', notes = '', priority = 3, limitUsd = USUAL_LIMITS.limitUsd }: NewGoal): Goal {
    const { store } = this.on
    if (title.trim() === '' || wish.trim() === '') throw new Error('A goal needs a title and what the owner wants.')
    if (store.list().filter(isOpen).length >= MOST_OPEN) throw new Error(`There are ${MOST_OPEN} open goals already. Ask the owner which one can go.`)
    const goal = store.add({
      title: title.trim().slice(0, 120), wish: wish.trim().slice(0, 20_000), doneWhen: doneWhen.trim().slice(0, 4000), notes: notes.trim().slice(0, 20_000),
      priority: Math.max(1, Math.min(5, Math.round(priority))),
      limitUsd: Math.min(USUAL_LIMITS.limitUsd, Math.max(0.05, limitUsd)), limitTurns: USUAL_LIMITS.limitTurns,
    }, Date.now())
    this.kernelRef?.emit('goals:changed', { id: goal.id })
    this.soon()
    return goal
  }

  answer(id: string, words: string = ''): Goal {
    const goal = this.on.work.answer(id, words)
    this.soon()
    return goal
  }

  pause(id: string): Goal { return this.on.work.pause(id) }
  drop(id: string): Goal { return this.on.work.drop(id) }
  finish(id: string): Goal { return this.on.work.finish(id) }
  setLimit(id: string, limitUsd: number): Goal {
    const goal = this.on.work.setLimit(id, limitUsd)
    this.soon()
    return goal
  }

  report(sessionId: string, report: GoalReport, notes?: string): Goal { return this.on.work.report(sessionId, report, notes) }
  get(id: string): Goal | undefined { return this.on.store.get(id) }
  need(id: string): Goal { return this.on.store.need(id) }
  list(): Goal[] { return this.on.store.list() }
  events(id: string, limit?: number): GoalEvent[] { return this.on.store.events(id, limit) }
  isWorkingOn(id: string): boolean { return this.on.work.isWorkingOn(id) }
  oldLessons(): OldLesson[] { return oldLessons(this.options.oldProjectsPath) }

  private noteCost(sessionId: string | undefined, usd: number): void {
    const id = goalOf(sessionId ?? '')
    if (id !== undefined && this.kept?.store.get(id) !== undefined) this.kept.work.noteCost(id, usd, sessionId?.includes(':sub:') === true)
  }

  private async tell({ goal, is }: GoalNews): Promise<void> {
    const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
    await pulse?.notify(is === 'done'
      ? { title: `Done: ${goal.title}`, body: goal.result, urgency: 'normal', source: 'goals', tags: ['goal', 'done'] }
      : { title: `Needs you: ${goal.title}`, body: goal.why, urgency: 'high', source: 'goals', tags: ['goal', 'asks'] })
  }

  /** What stands in every chat with the owner. */
  private renderOpen(): string {
    const open = this.on.store.list().filter(isOpen).slice(0, 8)
    if (open.length === 0) return ''
    const sentinel = this.kernelRef?.get<NyxService & { isFromOutside?(id: string): boolean }>('sentinel')
    const lines = open.map(({ id, title, status, why }) => sentinel?.isFromOutside?.(id) === true
      ? `- [${id}] ${status}: see goal_list for what it is about`
      : `- [${id}] "${title}": ${status === 'asking' ? `needs the owner: ${why.replace(/\s+/g, ' ').slice(0, 300)}` : status === 'waiting' ? `waits for ${why.replace(/\s+/g, ' ').slice(0, 200)}` : status === 'paused' ? 'put aside' : 'under way'}`)
    return `## Goals that you work on in the background\nWhat the owner says about one goes there with goal_answer.\n${lines.join('\n')}`
  }
}
