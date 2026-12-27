/**
 * What she works on at this moment, for the strip on the first screen: goals, helpers, plans and chats.
 * @module @nyx-os/web/now
 */

import type { NyxAgentService, NyxGoalsService, RunRecord } from '@nyx-os/agent'

/** `asks`: it waits for the owner. `soon`: its next turn comes by itself. */
type WorkState = 'works' | 'asks' | 'soon'

export interface CurrentWork {
  readonly kind: 'goal' | 'helper' | 'plan' | 'chat'
  /** The goal, or the run that a press on Stop ends. */
  readonly id: string
  readonly title: string
  readonly state: WorkState
  /** The steps of the turn that is open. */
  readonly steps: number
  /** From the list in her notes, when there is one. */
  readonly done: number
  readonly of: number
  /** The chat that shows it. */
  readonly chat: string
  /** The id of the helper that works on it. */
  readonly helper: string
}

const PARTS_OF_A_LIST = /^\s*[-*] \[([ xX])\]/gm
const goalOf = (sessionId: string): string | undefined => /^goal:([^:]+)/.exec(sessionId)?.[1]
/** One that stays stands in the id of the conversation. One for a single task has only a number there. */
const helperOf = (sessionId: string): string => /^app-with-(.+)--[^-]+$/.exec(sessionId)?.[1] ?? /(?::sub|^tm):([^:]+):[^:]+$/.exec(sessionId)?.[1] ?? ''
/** The first line of a helper's task says who gave it, and what it should know may stand in between. A long one leaves no room for the task. */
const taskOf = (title: string): string => title.replace(/^\[Handoff [^\]]*\]\s*(?:Context:\n[\s\S]*?(?:\n\nTask:\n|$)|Task:\n)/, '')
const stateOf = (runs: readonly RunRecord[]): WorkState => runs.some(run => run.status === 'waiting') ? 'asks' : runs.some(run => run.status === 'running') ? 'works' : 'soon'

export function currentWork(agent: NyxAgentService, goals: NyxGoalsService | undefined, open: readonly RunRecord[]): CurrentWork[] {
  const fromGoals = (goals?.list() ?? []).filter(goal => goal.status === 'active' || goal.status === 'asking').map((goal): CurrentWork => {
    const runs = open.filter(run => goalOf(run.sessionId) === goal.id)
    const list = [...goal.notes.matchAll(PARTS_OF_A_LIST)]
    return {
      kind: 'goal', id: goal.id, title: goal.title, chat: '', helper: '',
      state: goal.status === 'asking' ? 'asks' : runs.length > 0 ? stateOf(runs) : goals?.isWorkingOn(goal.id) === true ? 'works' : 'soon',
      steps: runs.reduce((sum, run) => sum + run.toolCalls, 0),
      done: list.filter(([, mark]) => mark !== ' ').length, of: list.length,
    }
  })
  const names = new Map(open.length === 0 ? [] : agent.listSessions(200).map(({ id, title }) => [id, title]))
  /** The question of a helper for one task also makes the run wait that started it. It counts once, where it comes from. */
  const isAskedBelow = (run: RunRecord): boolean => open.some(other => other.status === 'waiting' && other.sessionId.startsWith(`${run.sessionId}:sub:`))
  const fromRuns = open.filter(run => goalOf(run.sessionId) === undefined).map((run): CurrentWork => {
    const [chat = run.sessionId] = run.sessionId.split(':sub:')
    const isPart = chat !== run.sessionId || run.sessionId.startsWith('tm:')
    const isPlan = !isPart && run.title.startsWith('[Scheduled Task')
    const helper = helperOf(run.sessionId)
    const kind = isPart || helper !== '' ? 'helper' : isPlan ? 'plan' : 'chat'
    return {
      kind, id: run.id, state: isAskedBelow(run) ? 'works' : stateOf([run]), steps: run.toolCalls, done: 0, of: 0, chat, helper,
      title: isPart ? taskOf(run.title) : kind === 'plan' ? run.title : names.get(run.sessionId) ?? run.title,
    }
  })
  const order: readonly WorkState[] = ['asks', 'works', 'soon']
  return [...fromGoals, ...fromRuns].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state))
}
