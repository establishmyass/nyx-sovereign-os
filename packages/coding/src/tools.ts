/**
 * Her tool for coding agents, and the step behind it that holds what an agent wants to do against the owner's rules.
 * @module @nyx-os/coding/tools
 */

import { defineTool, type NyxTool } from '@nyx-os/kernel'
import { sendsOut } from '@nyx-os/sentinel'
import type { NyxCodingService } from './index.ts'
import type { CodingJob } from './types.ts'

const words = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const USUAL_MINUTES = 30
const MOST_MINUTES = 180
/** Longer than this she doesn't stand and wait. */
const USUAL_WAIT = 10

export function createCodingTools(coding: NyxCodingService): NyxTool[] {
  const show = (job: CodingJob): object => ({
    id: job.id, agent: coding.nameOf(job.agent), project: job.project, state: job.state,
    ...(job.state === 'working' ? { now: coding.nowOf(job.id), next: 'It goes on by itself. Wait again with op: wait, or do something else and come back. The owner is told when it ends.' } : {}),
    ...(job.report === '' ? {} : { report: job.report }),
    ...(job.changed === '' ? {} : { changed: job.changed }),
    ...(job.branch === '' ? {} : { branch: job.branch, next: `Its work is only on this branch. Commit what you have there first. Then read it (git diff HEAD...${job.branch}), try it, and merge it if it is good.` }),
    ...(job.state === 'done' && job.branch === '' ? { next: 'It changed nothing.' } : {}),
    ...(job.note === '' ? {} : { note: job.note }),
    ...(job.usd > 0 ? { cost: `$${job.usd.toFixed(2)}` } : {}),
  })
  const limits = (args: Record<string, unknown>): { readonly minutes: number } => ({ minutes: Math.max(1, Math.min(MOST_MINUTES, Number(args.minutes) || USUAL_MINUTES)) })
  const wait = async (job: CodingJob, args: Record<string, unknown>, sessionId: string, signal: AbortSignal | undefined): Promise<object> => show(await coding.wait(job.id, Math.max(0, Math.min(30, Number(args.waitMinutes ?? USUAL_WAIT))) * 60_000, sessionId, signal))

  return [
    defineTool({
      name: 'coding_agent',
      description: 'Give a coding task to an agent such as Claude Code, Codex or Antigravity. It works alone on a copy of one project in your workspace, and you get the result as a branch. Good for a larger change in code that you can describe and check. Small changes you make yourself.',
      parameters: {
        op: { type: 'string', required: true, enum: ['start', 'wait', 'go_on', 'stop', 'list'], description: '"go_on": more to do on a job that has ended, such as after you read it.' },
        project: { type: 'string', description: 'For start: its folder in your workspace, with a Git project in it. What Git ignores, and files with keys such as .env, stay with you.' },
        task: { type: 'string', description: 'For start and go_on: what to do, what matters in this project, how to check it, and what to leave alone. It sees nothing of this conversation.' },
        agent: { type: 'string', description: 'For start: its name, when the owner connected more than one.' },
        id: { type: 'string', description: 'For wait, go_on and stop.' },
        minutes: { type: 'integer', description: `The most that it may work. ${USUAL_MINUTES} without it, ${MOST_MINUTES} at most.` },
        waitMinutes: { type: 'integer', description: `How long you wait here for the end. ${USUAL_WAIT} without it, 30 at most, and 0 to go on with something else.` },
      },
      // Who gets the project is asked by name in `needsYes`. After that yes, a task for the same agent is no news.
      touches: ['outside-text'],
      missing: args => args?.op === 'list' || args?.op === 'stop' ? undefined : coding.missing(words(args?.agent)),
      worksWith: () => coding.agents().filter(({ isReady }) => isReady).map(({ name }) => name).join(', ') || undefined,
      needsYes: args => args.op === 'start' ? coding.whyAsk(words(args.agent), words(args.project)) : undefined,
      describe: args => args.op === 'start' || args.op === 'go_on' ? `${args.op === 'start' ? `Project: ${words(args.project)}` : `Job: ${words(args.id)}`}\n\n${words(args.task)}` : undefined,
      execute: async (args, { sessionId, runId, callId, signal }) => {
        const op = words(args.op)
        if (op === 'list') return { agents: coding.agents().map(({ name, isReady, isWorking }) => ({ name, state: isWorking ? 'works' : isReady ? 'free' : 'not connected' })), jobs: coding.list(10).map(show) }
        if (op === 'stop') return show(await coding.stopJob(words(args.id)))
        if (op === 'wait') return wait(coding.need(words(args.id)), args, sessionId, signal)
        const task = words(args.task)
        if (task === '') throw new Error('Say what there is to do.')
        const job = op === 'start'
          ? coding.begin({ agent: words(args.agent), project: words(args.project), task, ...limits(args) }, { sessionId, ...(runId === undefined ? {} : { runId }), ...(callId === undefined ? {} : { callId }) })
          : coding.goOn({ id: words(args.id), task, sessionId, ...limits(args) })
        return wait(job, args, sessionId, signal)
      },
    }),
    defineTool({
      name: 'coding_agent_step',
      behind: 'coding_agent',
      description: 'What a coding agent wants to do, before it does it. Nobody calls this but the desk of the coding agents.',
      parameters: {
        agent: { type: 'string', required: true }, job: { type: 'string', required: true },
        what: { type: 'string', required: true }, title: { type: 'string', required: true }, command: { type: 'string' },
      },
      groupOf: args => ({ group: sendsOut(words(args.command)) ? 'messages' : 'commands', site: '' }),
      needsYes: args => args.what === 'other' ? `${words(args.agent)} wants to do something, and Nyx can't tell what it does.` : undefined,
      describe: args => `${words(args.agent)} wants to do this in its copy of the project:\n${words(args.command) || words(args.title)}`,
      execute: (args, { callId = '' }) => {
        if (!coding.isAsking(callId)) throw new Error('Only a coding agent at work can ask for this.')
        return { ok: true, job: args.job }
      },
    }),
  ]
}
