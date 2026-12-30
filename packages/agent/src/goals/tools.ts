/**
 * Her tools for goals. How it goes on belongs to her, and whether it goes on belongs to the owner.
 * @module @nyx-os/agent/goals/tools
 */

import { MACHINE_CHATS, workBot, defineTool, isOwnerActor, type NyxTool, type NyxToolCallContext } from '@nyx-os/kernel'
import { fileList } from './evidence.ts'
import type { NyxGoalsService } from './index.ts'
import { isOpen } from './store.ts'
import type { Goal, GoalReport } from './types.ts'

const words = (value: unknown): string => typeof value === 'string' ? value.trim() : ''

/** A page or a mail that she reads in the background must not start work, answer for the owner or lift a limit. */
const ownerOnly = (_args?: unknown, about?: Pick<NyxToolCallContext, 'sessionId' | 'actor'>): string | undefined =>
  about && (MACHINE_CHATS.test(about.sessionId) || !isOwnerActor(about.actor)) ? 'Only when the owner writes to you in a chat. While you work on a goal, put it into your notes, or end with goal_update "stuck" and say what you need from them. In a plan, tell them in your answer.' : undefined

export function needOwner(ctx: NyxToolCallContext): void {
  const reason = ownerOnly(undefined, ctx)
  if (reason) throw new Error(reason)
}

// The executing bot owns a delegated goal. Its destination chat can belong to the caller.
function ownGoal(goals: NyxGoalsService, id: string, ctx: NyxToolCallContext): Goal {
  const helper = workBot(ctx) ?? ''
  const goal = goals.get(id)
  if (!goal || goal.helper !== helper) throw new Error('There is no goal with this id. goal_list shows them.')
  return goal
}

const show = ({ id, title, status, why, result, waitUntil, usedUsd, limitUsd, turns, revision, files, receipt, archivedAt, acceptedAt }: Goal): object => ({
  id, title, status, revision,
  ...(files.length === 0 ? {} : { requiredFiles: files }),
  ...(receipt === null ? {} : { receipt }),
  ...(acceptedAt === 0 ? {} : { acceptedAt }),
  ...(archivedAt === 0 ? {} : { archivedAt }),
  ...(status === 'asking' ? { needsFromOwner: why } : {}),
  ...(status === 'waiting' ? { waitsFor: why, until: new Date(waitUntil).toISOString() } : {}),
  ...(result === '' ? {} : { result }),
  used: `${limitUsd > 0 ? `$${usedUsd.toFixed(2)} of $${limitUsd.toFixed(2)}, ` : ''}${turns} ${turns === 1 ? 'turn' : 'turns'}`,
})

export const createGoalTools = (goals: NyxGoalsService): NyxTool[] => [
  defineTool({
    name: 'goal_start',
    missing: ownerOnly,
    description: 'Start something bigger that you work on in the background until it is done, so that this chat stays free. Use it for everything that takes more than a few minutes, also when the owner doesn\'t say "goal". Don\'t begin with it here. What comes out, or what you need from the owner, comes into this chat by itself, so plan nothing for that. What you can finish now, just do. For a set time there is schedule_manage.',
    parameters: {
      title: { type: 'string', required: true, description: 'A few words.' },
      wish: { type: 'string', required: true, description: 'What the owner wants, in their own words, with everything that they said about it. You don\'t see this chat there.' },
      files: { type: 'array', items: { type: 'string' }, description: 'Workspace paths of ALL files to deliver. List each required output separately.' },
      doneWhen: { type: 'string', description: 'What is there or true when it is done. Somebody who only reads checks it at the end.' },
      notes: { type: 'string', description: 'What you know already that helps: files, addresses, a first plan.' },
      priority: { type: 'integer', description: 'From 1 (can wait) to 5 (first). 3 without it.' },
      limitUsd: { type: 'number', description: 'Omit unless the owner explicitly set a positive USD limit for the AI cost of this task. Never infer it from a purchase price or project budget.' },
    },
    execute: (args, ctx) => {
      needOwner(ctx)
      const goal = goals.begin({
        files: fileList(args.files), title: words(args.title), wish: words(args.wish), doneWhen: words(args.doneWhen), notes: words(args.notes),
        ...(typeof args.priority === 'number' ? { priority: args.priority } : {}),
        ...(typeof args.limitUsd === 'number' ? { limitUsd: args.limitUsd } : {}),
        chat: ctx.sessionId, helper: workBot(ctx) ?? '', ...(ctx.allowedTools === undefined ? {} : { tools: ctx.allowedTools }),
      })
      return { ...show(goal), note: 'It starts by itself in a moment. Say so in a short sentence, and the chat is free.' }
    },
  }),
  defineTool({
    name: 'goal_update',
    description: 'End your turn for a goal in the background: how it stands, and your notes for the next turn. Only there, and once at the end. You may also keep your notes with it in between, with state "working".',
    parameters: {
      state: { type: 'string', required: true, enum: ['working', 'waiting', 'stuck', 'done'], description: '"working": there is more to do. "waiting": only time helps, such as for a reply. "stuck": only the owner can say how it goes on. "done": all of it is there.' },
      text: { type: 'string', required: true, description: 'For the owner, in one to three plain sentences without ids or names of tools. Done: what came out and where they find it. Stuck: what you need from them. Waiting: for what. Working: what you did.' },
      notes: { type: 'string', description: 'All your notes for the next turn, in the place of the old ones: what is done and where it is, what you found out, what comes next.' },
      files: { type: 'array', items: { type: 'string' }, description: 'With "done", the actual workspace paths of all deliverables. Each is separately checked.' },
      waitMinutes: { type: 'integer', description: 'With "waiting": when to look again. 60 without it, and 43200 (30 days) at most.' },
    },
    execute: (args, { sessionId }) => {
      const report: GoalReport = {
        files: fileList(args.files), state: args.state as GoalReport['state'], text: words(args.text).slice(0, 2000),
        ...(typeof args.waitMinutes === 'number' ? { waitMinutes: Math.max(1, Math.min(43_200, Math.round(args.waitMinutes))) } : {}),
      }
      const { id } = goals.report(sessionId, report, typeof args.notes === 'string' ? args.notes.trim().slice(0, 20_000) : undefined)
      return { id, kept: true, note: report.state === 'working' ? 'Go on, or end here and the next turn goes on.' : 'End your turn now with a short sentence.' }
    },
  }),
  defineTool({
    name: 'goal_answer',
    missing: ownerOnly,
    description: 'Do with a goal what the owner just decided: go on with what they said, put it aside, give it up, or take it as done. What they add reaches you there also in the middle of a turn.',
    parameters: {
      id: { type: 'string', required: true, description: 'From goal_list.' },
      decision: { type: 'string', required: true, enum: ['add', 'go_on', 'pause', 'drop', 'done'], description: 'add only saves new instructions. go_on resumes with existing limits. Neither raises a limit.' },
      answer: { type: 'string', description: 'With "go_on": what the owner said, in their words.' },
    },
    execute: (args, ctx) => {
      needOwner(ctx)
      const { id, tools } = ownGoal(goals, words(args.id), ctx)
      switch (args.decision) {
        case 'pause': return show(goals.pause(id))
        case 'drop': return show(goals.drop(id))
        case 'done': return show(goals.finish(id))
      }
      const answer = words(args.answer).slice(0, 4000)
      // Through its words, a helper with few tools would get at all of hers.
      if (answer !== '' && ctx.allowedTools !== undefined && (tools === '' || tools.split(',').some(tool => ctx.allowedTools?.has(tool) !== true))) {
        throw new Error('This goal may use more tools than you, so you can\'t say what it does. Ask the owner to tell Nyx in a direct chat, or to write it under Activity.')
      }
      return show(args.decision === 'add' ? goals.amend(id, answer, ctx.sessionId) : goals.answer(id, answer, ctx.sessionId))
    },
  }),
  defineTool({
    name: 'goal_list',
    description: 'What you work on in the background, how far it is, what waits for the owner, and what came out of the last ones.',
    parameters: { id: { type: 'string', description: 'For one goal with your notes and what happened.' } },
    execute: (args, ctx) => {
      if (words(args.id) !== '') {
        const goal = ownGoal(goals, words(args.id), ctx)
        const doing = goals.doing(goal.id)
        return { ...show(goal), ...(doing.length === 0 ? {} : { atWorkNow: doing }), wish: goal.wish, ...(goal.doneWhen === '' ? {} : { doneWhen: goal.doneWhen }), notes: goal.notes, happened: goals.events(goal.id).filter(event => event.kind !== 'began' && event.kind !== 'ended' && event.kind !== 'receipt').map(({ at, kind, text }) => `${new Date(at).toISOString()} ${kind}: ${text.slice(0, 300)}`) }
      }
      const helper = workBot(ctx) ?? ''
      const all = goals.list().filter(goal => goal.helper === helper)
      return { goals: [...all.filter(isOpen), ...all.filter(goal => !isOpen(goal)).slice(0, 10)].map(show) }
    },
  }),
]
