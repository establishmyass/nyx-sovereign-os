/**
 * The same goal and receipt in the originating chat, Activity and after a restart.
 * @module @nyx-os/web/goal-routes
 */
import { isOpen, withoutSources, type NyxAgentService, type NyxGoalsService } from '@nyx-os/agent'
import type { NyxKernel } from '@nyx-os/kernel'
import type { NyxRouterService } from '@nyx-os/router'
import { RequestError, text, type JsonBody } from './json-route.ts'

type Goal = ReturnType<NyxGoalsService['need']>

export function goalRows(kernel: NyxKernel, chat: string | null = null): object {
  const goals = kernel.get<NyxGoalsService>('goals')
  if (goals === undefined) return { goals: [], results: [], otherResults: 0 }
  const all = goals.list()
  const here = chat === null ? all : all.filter(goal => goal.chat === chat)
  const row = (goal: Goal): object => goalDetails(kernel, goals, goal)
  return {
    goals: here.filter(isOpen).map(row),
    results: here.filter(goal => !isOpen(goal) && (chat === null || goal.archivedAt === 0)).map(row),
    otherResults: all.filter(goal => goal.chat !== chat && goal.status === 'done' && goal.archivedAt === 0).length,
  }
}

function goalDetails(kernel: NyxKernel, goals: NyxGoalsService, goal: Goal): object {
  const router = kernel.get<NyxRouterService>('router')
  const { id, title, chat, helper, tools, wish, doneWhen, status, question, why, waitUntil, notes, limitUsd, usedUsd, limitTurns, turns, revision, acceptedAt, archivedAt, result, receipt, updatedAt, files } = goal
  const spend = router?.goalSpend(id)
  return {
    id, title, chat, helper, tools, wish, doneWhen, status, question, why: withoutSources(why), waitUntil, notes, limitUsd, usedUsd: Math.max(spend?.chargedUsd ?? 0, usedUsd),
    limitTurns, turns, revision, acceptedAt, archivedAt, result: withoutSources(result), receipt, previousReceipts: goals.previousReceipts(id), updatedAt, files,
    heldUsd: spend?.heldUsd ?? 0, isWorking: goals.isWorkingOn(id), canRetry: question === 'delivery' && goals.canRetry(id),
    happened: goals.events(id, 40).filter(event => ['turn', 'refused', 'answer', 'limits'].includes(event.kind)).slice(-6).map(({ at, kind, text: words }) => ({ at, kind, text: withoutSources(words).slice(0, 600) })),
  }
}

/** Private, online-only. Keep search terms out of request URLs and access logs. */
export function completedWork(kernel: NyxKernel, body: JsonBody): object {
  const goals = kernel.require<NyxGoalsService>('goals')
  const offset = body.offset ?? 0
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new RequestError('Invalid offset.')
  const bot = body.bot === undefined ? undefined : text(body.bot)
  const rows = goals.completed(text(body.search).trim().slice(0, 200), bot, offset)
  const bots = kernel.require<NyxAgentService>('agent').listTeammates().map(({ id, name }) => ({ id, name }))
  return { items: rows.slice(0,12).map(goal => goalDetails(kernel, goals, goal)), more: rows.length > 12, bots }
}

export function decideGoal(goals: NyxGoalsService, body: JsonBody): object {
  const id = text(body.id)
  const goal = goals.get(id)
  if (goal === undefined) throw new RequestError('That goal is gone.', 404)
  const words = text(body.answer).slice(0, 4000)
  const revision = body.revision
  const saved = (next: Goal): object => ({ revision: next.revision, status: next.status, question: next.question })
  try {
    // Even if it ran out of money as the owner typed, save their words. Never treat them as approval.
    if (body.decision === 'amend' || (body.decision === 'go-on' && words !== '' && revision !== undefined && revision !== goal.revision)) {
      return saved(goals.amend(id, words))
    }
    // A stop must remain available while the current turn is incurring charges.
    if (body.decision === 'pause' && isOpen(goal)) return saved(goals.pause(id))
    if (revision !== undefined && revision !== goal.revision) throw new RequestError('This goal changed. Review it again before confirming.', 409)
    switch (body.decision) {
      case 'go-on': return saved(goals.answer(id, words))
      case 'drop': return saved(goals.drop(id))
      case 'done': return saved(goals.finish(id))
    }
    if (typeof revision !== 'number') throw new RequestError('Refresh this goal before confirming.', 409)
    switch (body.decision) {
      case 'resolve-receipt':
      case 'checked': {
        const result = body.resolution
        if (result !== undefined && result !== 'hold' && result !== 'applied' && result !== 'retry') throw new RequestError('Choose a review outcome.')
        return saved(goals.checked(id, revision, words, result))
      }
      case 'limit': {
        // No amount means leave the current limit alone. Only an explicit
        // removal on this revision may lift an existing cap.
        if (body.removeLimit === true && body.limitUsd !== undefined) throw new RequestError('Choose either a spending limit or removal.')
        const usd = body.removeLimit === true ? null
          : body.limitUsd === undefined ? goal.limitUsd || null
            : typeof body.limitUsd === 'number' ? body.limitUsd : Number(text(body.limitUsd).replace(',', '.'))
        if (body.removeTurnLimit === true && body.limitTurns !== undefined) throw new RequestError('Choose either a turn limit or removal.')
        const turns = body.removeTurnLimit === true ? 0 : body.limitTurns === undefined ? undefined : Number(body.limitTurns)
        if (body.removeTurnLimit !== true && turns !== undefined && (!Number.isSafeInteger(turns) || turns < 1)) throw new RequestError('Choose a positive turn limit.')
        return saved(goals.setLimit(id, usd, revision, turns))
      }
      case 'revise':
      case 'archive':
      case 'accept': return saved(goals.review(id, revision, body.decision, words))
      default: throw new RequestError('Say what to do with it.')
    }
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw new RequestError(error instanceof Error ? error.message : String(error))
  }
}
