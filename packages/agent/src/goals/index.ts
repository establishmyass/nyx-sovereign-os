/**
 * @nyx-os/agent/goals — What she works on in the background until it is done.
 * @module @nyx-os/agent/goals
 */

import type { FileChangeGuard } from '@nyx-os/workspace'
import type { ToolPreExecuteRequest, ToolPreExecuteDecision } from '@nyx-os/kernel'
import type { Resolution } from './reviews.ts'
import { BaseNyxService, offerAbility, type AbilityRegistry, type Disposer, type NyxKernel, type NyxService, type SystemPromptRegistry, type ToolRegistry } from '@nyx-os/kernel'
import type { NyxPulseService } from '@nyx-os/pulse'
import type { NyxRouterService } from '@nyx-os/router'
import { requestDigest } from '../receipt.ts'
import { fileList } from './evidence.ts'
import { withoutSources } from '../sources.ts'
import { noteEnd, oldLessons, takeOver, type OldLesson } from './old-projects.ts'
import { GoalStore, isOpen } from './store.ts'
import { createGoalTools } from './tools.ts'
import type { Goal, GoalEvent, GoalReport, GoalWorker, NewGoal, PreviousGoalReceipt } from './types.ts'
import { newsInChat } from './words.ts'
import { GoalWork, USUAL_LIMITS, goalOf, type GoalNews, type GoalOutcome } from './work.ts'

export type * from './types.ts'
export type { GoalOutcome } from './work.ts'
export { isOpen } from './store.ts'

const MOST_OPEN = 20
/** What ended stays in mind for so long. */
const JUST_NOW_MS = 24 * 3_600_000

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

    // A crash between ledger commit and the usage event must not give a goal its money back.
    const router = kernel.get<NyxRouterService>('router')
    if (router !== undefined) for (const goal of store.list()) {
      const usd = router.goalSpend?.(goal.id).chargedUsd ?? 0
      if (usd > goal.usedUsd) store.addCost(goal.id, usd - goal.usedUsd)
    }

    this.disposers.push(
      kernel.intercept<ToolPreExecuteRequest, ToolPreExecuteDecision>('tools:pre-execute', async (req, next) => {
        const decision = await next(req)
        if (!decision.allow || work.allowStep(req.ctx.sessionId, req.ctx.callId, req.toolName, decision.args)) return decision
        return { allow: false, args: decision.args, reason: 'An interrupted operation is protected. Do not repeat it or try another tool to carry it out.' }
      }),
      // The setting of the owner still has the name from before.
      offerAbility(kernel, { id: 'projects', order: 85, name: 'Goals', about: 'Works on something bigger in the background until it is done, looks it over at the end, and tells you.', tools: /^goal_/, words: /\b(?:goals?|projects?|background|long job)\b|目标|项目|后台/ }),
      kernel.on<{ sessionId?: string, costUsd: number }>('router:usage', ({ sessionId, costUsd }) => { this.noteCost(sessionId, costUsd) }),
      kernel.on<{ sessionId: string, code: string }>('sentinel:approval-requested', ({ sessionId, code }) => { if (work.noteQuestion(sessionId, code)) this.soon() }),
      kernel.on<{ code: string }>('sentinel:approval-resolved', ({ code }) => { work.noteAnswer(code) }),
    )
    const prompts = kernel.get<SystemPromptRegistry>('prompts')
    // Each bot has its own work. Never inject another bot’s goals into its context.
    if (prompts !== undefined) this.disposers.push(prompts.registerContext({ name: 'nyx:goals', order: 140, render: (reader, tools) => reader === undefined && tools?.has('goal_list') !== false ? this.renderGoals() : '' }))
    const tools = kernel.get<ToolRegistry>('tools')
    if (tools !== undefined) this.disposers.push(...createGoalTools(this).map(tool => tools.register(tool)))

    if ((this.options.everyMs ?? 0) > 0) {
      this.timer = setInterval(() => { this.workOn() }, this.options.everyMs)
      this.timer.unref()
    }
  }

  override stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.kept?.work.stop()
    this.kept?.store.close()
    this.kept = undefined
    super.stop()
  }

  /** Bind a write to a currently running goal and its durable local call id. */
  fileGuard(session: string, call?: string): FileChangeGuard { return this.on.work.fileGuard(session, call) }

  setWorker(worker: GoalWorker | undefined): void { this.on.work.worker = worker }

  /** One turn for the goal that comes next, or for this one. */
  async workOnce(goalId?: string, now: number = Date.now()): Promise<{ readonly outcome: GoalOutcome | 'nothing-to-do' | 'switched-off', readonly goal?: Goal }> {
    const { store, work } = this.on
    if (this.kernelRef?.get<AbilityRegistry>('abilities')?.isOn('projects') === false) return { outcome: 'switched-off' }
    const next = work.next(now)
    const goal = goalId === undefined || next === undefined ? next : store.get(goalId)
    if (goal === undefined || goal.waitUntil > now || (goal.status !== 'active' && goal.status !== 'waiting')) return { outcome: 'nothing-to-do' }
    const outcome = await work.turn(goal.id, now)
    this.kernelRef?.emit('goals:changed', { id: goal.id })
    return { outcome, ...(this.kept === undefined ? {} : { goal: store.need(goal.id) }) }
  }

  /** Begin a turn for every goal that can go on now, side by side. Whenever one ends, the next look begins. */
  private workOn(): void {
    if (this.timer === undefined || this.kept === undefined) return
    const { work } = this.kept
    // A turn takes its place before the first thing that it waits for, so the next look already sees it.
    for (let goal = work.next(Date.now()); goal !== undefined; goal = work.next(Date.now())) {
      void this.workOnce(goal.id).then(({ goal: worked }) => { if (worked !== undefined) this.workOn() }, () => { /* The next look tries again. */ })
      if (!work.isWorkingOn(goal.id)) return
    }
  }

  hasReceipt(key: string): boolean { return this.on.store.byClientKey(key) !== undefined }

  /** Something new begins now, and not at the next look. */
  private soon(): void { if (this.timer !== undefined) setTimeout(() => { this.workOn() }, 50).unref() }

  get canSchedule(): boolean {
    return this.timer !== undefined && this.on.work.worker !== undefined && this.kernelRef?.get<AbilityRegistry>('abilities')?.isOn('projects') !== false
  }

  begin({ clientKey, delegated, title, wish, files, doneWhen = '', notes = '', priority = 3, limitUsd, chat = '', helper = '', tools }: NewGoal, prepareChat?: () => void): Goal {
    const { store } = this.on
    // Compare the original request, not mutable fields such as current notes, budget or tool permissions.
    const receipt = clientKey === undefined ? undefined : {
      clientKey, digest: requestDigest({ chat, helper, title, wish, files, doneWhen, notes, priority, limitUsd }),
    }
    const existing = receipt && store.byClientKey(receipt.clientKey, receipt.digest)
    if (existing) return existing
    if (limitUsd !== undefined && (!Number.isFinite(limitUsd) || limitUsd <= 0)) throw new Error('The limit must be above zero.')
    if (title.trim() === '' || wish.trim() === '') throw new Error('A goal needs a title and what the owner wants.')
    if (store.list().filter(isOpen).length >= MOST_OPEN) throw new Error(`There are ${MOST_OPEN} open goals already. Ask the owner which one can go.`)
    // Validate and deduplicate before creating any conversation metadata.
    // Redelivery of a receipt must not recreate a deleted conversation.
    prepareChat?.()
    const goal = store.add({
      ...receipt, ...(delegated ? {delegated} : {}), files: fileList(files), title: title.trim().slice(0, 120), wish: wish.trim().slice(0, 20_000), doneWhen: doneWhen.trim().slice(0, 4000), notes: notes.trim().slice(0, 20_000),
      priority: Math.max(1, Math.min(5, Math.round(priority))),
      limitUsd: limitUsd ?? USUAL_LIMITS.limitUsd, limitTurns: USUAL_LIMITS.limitTurns,
      chat, helper, ...(tools === undefined ? {} : { tools }),
    }, Date.now())
    this.kernelRef?.emit('goals:changed', { id: goal.id })
    this.soon()
    return goal
  }

  private changed(goal: Goal): Goal {
    this.kernelRef?.emit('goals:changed', { id: goal.id })
    this.soon()
    return goal
  }

  /** `from` is the chat in which the owner said it, when it wasn't in the app under Activity. */
  answer(id: string, words: string = '', from?: string): Goal { return this.changed(this.on.work.answer(id, words, from)) }
  amend(id: string, words: string, from?: string): Goal { return this.changed(this.on.work.answer(id, words, from, true)) }
  pause(id: string): Goal { return this.changed(this.on.work.pause(id)) }
  drop(id: string): Goal { return this.changed(this.on.work.drop(id)) }
  finish(id: string): Goal { return this.changed(this.on.work.finish(id)) }
  checked(id: string, revision: number, words: string, resolution?: Resolution): Goal { return this.changed(this.on.work.checked(id, revision, words, resolution)) }
  canSubmitMail(session: string): boolean { return this.on.work.canSubmitMail(session) }
  canRetry(id: string): boolean { return this.on.work.canRetry(id) }
  retryOrigin(session: string, call: string, tool: string): { sessionId: string, callId: string, tool: string } | undefined {
    return this.on.store.reviews.origin(session, call, tool)
  }
  setLimit(id: string, limitUsd: number | null, revision: number, limitTurns?: number): Goal {
    const held = this.kernelRef?.get<NyxRouterService>('router')?.goalSpend?.(id).heldUsd ?? 0
    return this.changed(this.on.work.setLimit(id, limitUsd, revision, limitTurns, held))
  }

  review(id: string, revision: number, decision: 'accept' | 'archive' | 'revise', words: string = ''): Goal {
    if (decision === 'revise' && !isOpen(this.need(id)) && this.list().filter(isOpen).length >= MOST_OPEN) throw new Error('Too many open goals.')
    return this.changed(this.on.work.review(id, revision, decision, words))
  }

  report(sessionId: string, report: GoalReport, notes?: string): Goal {
    const goal = this.on.work.report(sessionId, report, notes)
    this.kernelRef?.emit('goals:changed', { id: goal.id })
    return goal
  }
  get(id: string): Goal | undefined { return this.on.store.get(id) }
  need(id: string): Goal { return this.on.store.need(id) }
  list(): Goal[] { return this.on.store.list() }
  completed(words: string, bot: string | undefined, offset: number): Goal[] { return this.on.store.completed(words, bot, offset) }
  previousReceipts(id: string): PreviousGoalReceipt[] { return this.on.store.previousReceipts(id) }
  events(id: string, limit?: number): GoalEvent[] { return this.on.store.events(id, limit) }
  isWorkingOn(id: string): boolean { return this.on.work.isWorkingOn(id) }
  /** What she did last for a goal, while she is at it. */
  doing(id: string): readonly string[] { return this.on.work.doing(id) }
  oldLessons(): OldLesson[] { return oldLessons(this.options.oldProjectsPath) }

  private noteCost(sessionId: string | undefined, usd: number): void {
    const id = goalOf(sessionId ?? '')
    if (id !== undefined && this.kept?.store.get(id) !== undefined && usd > 0) {
      this.kept.work.noteCost(id, usd, sessionId?.includes(':sub:') === true)
      this.kernelRef?.emit('goals:changed', { id })
    }
  }

  /** The news stands in the chat where the goal began, as a message of hers, and the alert leads there. */
  private async tell({ goal, is }: GoalNews): Promise<void> {
    const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
    const stands = goal.chat !== '' && this.on.work.worker?.tell?.(goal, newsInChat(goal, is)) === true
    const place = stands ? [`chat:${goal.chat}`] : []
    await pulse?.notify(is === 'done'
      ? { title: `Done: ${goal.title}`, body: withoutSources(goal.result), urgency: 'normal', source: 'goals', tags: ['goal', 'done', ...place] }
      : { title: `Needs you: ${goal.title}`, body: withoutSources(goal.why), urgency: 'high', source: 'goals', tags: ['goal', 'asks', ...place] })
  }

  /** Open and recently completed work belonging to the primary bot only. */
  private renderGoals(now: number = Date.now()): string {
    // Independently submitted work has its own cards and context. Do not copy
    // its title, intermediate questions or result into every other model prompt.
    const all = this.on.store.list(true).filter(goal => !goal.helper)
    const open = all.filter(isOpen).slice(0, 8)
    const over = all.filter(({ status, updatedAt, archivedAt }) => status === 'done' && archivedAt === 0 && now - updatedAt < JUST_NOW_MS).slice(0, 5)
    if (open.length + over.length === 0) return ''
    const sentinel = this.kernelRef?.get<NyxService & { isFromOutside?(id: string): boolean }>('sentinel')
    const lines = open.map(({ id, title, status, why }) => sentinel?.isFromOutside?.(id) === true
      ? `- [${id}] ${status}: see goal_list for what it is about`
      : `- [${id}] "${title}": ${status === 'asking' ? `needs the owner: ${why.replace(/\s+/g, ' ').slice(0, 300)}` : status === 'waiting' ? `waits for ${why.replace(/\s+/g, ' ').slice(0, 200)}` : status === 'paused' ? 'put aside' : 'under way'}`)
    const ended = over.map(({ id, title, result }) => sentinel?.isFromOutside?.(id) === true
      ? `- [${id}] done: see goal_list for what came out`
      : `- [${id}] "${title}": done. ${result.replace(/\s+/g, ' ').slice(0, 400)}`)
    return [
      ...(open.length === 0 ? [] : ['## Goals that you work on in the background\nWhat the owner says about one goes there with goal_answer, also in the middle of its work. How far one is, says goal_list.', ...lines]),
      ...(ended.length === 0 ? [] : [`${open.length === 0 ? '' : '\n'}## Goals that ended in the last day\nWhen the owner speaks of a result, they may mean one of these.`, ...ended]),
    ].join('\n')
  }
}
