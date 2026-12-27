/**
 * Her tools for giving work to somebody else, and for a step that goes on beside the chat.
 * @module @nyx-os/agent/weapons/helper-tools
 */

import { randomUUID } from 'node:crypto'
import { defineTool, type NyxTool, type NyxToolCallContext } from '@nyx-os/kernel'
import type { NyxGoalsService } from '../goals/index.ts'
import { needOwner } from '../goals/tools.ts'
import type { Helpers } from '../helpers.ts'
import type { LiveRuns } from '../live-runs.ts'
import type { AgentParts } from '../parts.ts'
import { toolsOfHelper, type TeammateRecord, type UpsertTeammateInput } from '../teammates.ts'
import { THINKS, readThinks, thinksOf, workFor } from '../thinking.ts'

const HOW_WELL = '"strong" for hard work, which costs more.'
const BACKGROUND = 'True for work of more than a few minutes. It goes on after your answer, you get back at once, and what comes out stands in this chat later.'
const USUAL_BUDGET = 5
const words = (value: unknown): string => typeof value === 'string' ? value.trim() : ''

/** What the owner reads before a helper that stays is made or gets more. Each part is one line, so that no job can write a limit of its own below it. */
const describeHelper = (args: Readonly<Record<string, unknown>>, old: TeammateRecord | undefined): string => {
  const line = (value: string): string => value.replace(/\s+/g, ' ')
  const tools = Array.isArray(args.allowedTools) ? args.allowedTools.map(String) : old?.allowedTools ?? []
  const budget = typeof args.dailyBudgetUsd === 'number' ? args.dailyBudgetUsd : old?.dailyBudgetUsd ?? USUAL_BUDGET
  return [
    `Name: ${line(words(args.name) || old?.name || 'Helper')}`,
    `Job: ${line(words(args.personaPrompt) || old?.personaPrompt || 'none yet')}`,
    `May use: ${tools.length === 0 ? 'everything that Nyx may use' : line(tools.join(', '))}`,
    `Limit for a day: ${budget === 0 ? 'none' : `$${budget.toFixed(2)}`}`,
  ].join('\n')
}

const show = ({ role, ...helper }: TeammateRecord): object => ({ ...helper, thinks: thinksOf(role) })

export function createHelperTools(parts: AgentParts, helpers: Helpers, steer: LiveRuns['steer'], saveHelper: (input: UpsertTeammateInput) => TeammateRecord): NyxTool[] {
  /** Long work for somebody else is a goal of theirs: it has a limit, outlives a restart, and brings its result home. */
  const beginBeside = (task: string, helper: TeammateRecord | undefined, ctx: NyxToolCallContext): object => {
    needOwner(ctx)
    const goals = parts.abilities.isOn('projects') ? parts.kernel.get<NyxGoalsService>('goals') : undefined
    if (goals === undefined) throw new Error('Nothing can go on in the background here. Do it without "background".')
    // Never more than the helper may use, nor more than whoever sends it.
    const limit = helper === undefined ? undefined : toolsOfHelper(helper)
    const own = limit === undefined ? undefined : new Set([...limit, 'tool_search'])
    const tools = own === undefined || ctx.allowedTools === undefined ? own ?? ctx.allowedTools : new Set([...own].filter(name => ctx.allowedTools?.has(name)))
    const by = helper?.id ?? ctx.helperId
    const title = task.replace(/\s+/g, ' ').slice(0, 80)
    const { id } = goals.begin({ title, wish: task, chat: ctx.sessionId, ...(by === undefined ? {} : { helper: by }), ...(tools === undefined ? {} : { tools }) })
    parts.sentinel?.passMarks(ctx.sessionId, `project:${id}`)
    return { started: true, id, note: 'It goes on by itself, as one of the goals. What comes out stands in this chat later. Say in a short sentence that it is under way.' }
  }
  const find = (args: Readonly<Record<string, unknown>>): TeammateRecord | undefined => parts.teammates.list().find(helper => helper.id === args.id || helper.name.toLowerCase() === (words(args.name) || words(args.id)).toLowerCase())
  return [
    defineTool({
      name: 'subagent_delegate',
      description: 'Give a clear part of a job to a helper that works on its own and reports back. Several that you call at once work side by side. Say everything it needs, because it doesn\'t see this conversation. For the same question about several things, such as six phones, give each thing to a helper of its own, ask all of them for the same facts, and compare the reports.',
      parameters: {
        task: { type: 'string', required: true, description: 'What it does, what it needs to know for that, and what it brings back.' },
        thinks: { type: 'string', enum: THINKS, description: HOW_WELL },
        maxSteps: { type: 'integer', description: '6 without it, 12 at most.' },
        background: { type: 'boolean', description: BACKGROUND },
      },
      execute: async (args, callCtx) => {
        const task = String(args.task ?? '')
        if (args.background === true) return beginBeside(task, undefined, callCtx)
        helpers.nextHop(callCtx.runId)
        const result = await helpers.chatFor(callCtx.sessionId, {
          sessionId: `${callCtx.sessionId}:sub:${randomUUID().slice(0, 8)}`,
          ...(callCtx.runId === undefined ? {} : { parentRunId: callCtx.runId }),
          ...(callCtx.callId === undefined ? {} : { forCallId: callCtx.callId }),
          role: workFor(readThinks(args.thinks) ?? 'usual'),
          message: task,
          maxSteps: Math.max(1, Math.min(12, Number(args.maxSteps ?? 6))),
          actor: 'subagent',
          ...(callCtx.allowedTools === undefined ? {} : { allowedTools: callCtx.allowedTools }),
          ...(callCtx.signal === undefined ? {} : { signal: callCtx.signal }),
        })
        return { ok: true, routeUsed: result.routeUsed, steps: result.steps, ...parts.sources.takeOver(callCtx.sessionId, result.text) }
      },
    }),
    defineTool({
      name: 'teammate_manage',
      description: 'Create, change, list or remove helpers (bots) that stay: each with a name, a job, a chat with the owner, its own folder, the tools it may use and a daily limit. Work out with the owner first what it is responsible for. Then call this: they see name, job, tools and limit, and it is made after their yes. For one task now, subagent_delegate needs no such helper.',
      parameters: {
        op: { type: 'string', required: true, enum: ['create', 'list', 'update', 'delete'] },
        id: { type: 'string', description: 'For update and delete: from op: list.' },
        name: { type: 'string' },
        personaPrompt: { type: 'string', description: 'Its job, in full sentences to it. Nothing else says what it is.' },
        thinks: { type: 'string', enum: THINKS, description: HOW_WELL },
        allowedTools: { type: 'array', items: { type: 'string' }, description: 'Names of tools. Without it, all of yours.' },
        dailyBudgetUsd: { type: 'number', description: 'Dollars that it may use in a day. 5 without it, and 0 is no limit.' },
        handoffTargets: { type: 'array', items: { type: 'string' }, description: 'Ids of the helpers to which it may hand work on. Without it, all.' },
      },
      // Before the owner is asked about something that can't be.
      missing: (args = {}) => {
        const old = find(args)
        if (args.op === 'create' && old !== undefined) return `There is a helper "${old.name}" already. Use op: update with the id ${old.id}, or another name.`
        if (args.op === 'create' && (words(args.name) === '' || words(args.personaPrompt) === '')) return 'A helper needs a name and a job in `personaPrompt`. Work both out with the owner.'
        return args.op === 'update' && old === undefined ? 'There is no such helper. See op: list.' : undefined
      },
      // Whoever stays, may use tools and costs money every day is the owner's to decide.
      needsYes: args => args.op === 'create' ? 'She wants to make a helper that stays.'
        : args.op === 'update' && (args.allowedTools !== undefined || args.dailyBudgetUsd !== undefined || args.handoffTargets !== undefined) ? 'She wants to change what a helper may use or spend.' : undefined,
      describe: args => args.op === 'create' || args.op === 'update' ? describeHelper(args, args.op === 'update' ? find(args) : undefined) : undefined,
      execute: (args) => {
        const op = String(args.op ?? 'list')
        if (op === 'list') return { teammates: parts.teammates.list().map(show) }
        if (op === 'delete') return { deleted: parts.teammates.delete(String(args.id ?? '')) }
        const old = find(args)
        const saved = saveHelper({
          ...(old === undefined ? typeof args.id === 'string' && args.id !== '' ? { id: args.id } : {} : { id: old.id }),
          name: String(args.name ?? old?.name ?? args.id ?? 'Helper'),
          role: readThinks(args.thinks) === undefined ? old?.role ?? workFor('usual') : workFor(readThinks(args.thinks) ?? 'usual'),
          personaPrompt: String(args.personaPrompt ?? old?.personaPrompt ?? ''),
          ...(Array.isArray(args.allowedTools) ? { allowedTools: args.allowedTools.map(String) } : {}),
          ...(typeof args.dailyBudgetUsd === 'number' ? { dailyBudgetUsd: args.dailyBudgetUsd } : {}),
          ...(Array.isArray(args.handoffTargets) ? { handoffTargets: args.handoffTargets.map(String) } : {}),
        })
        return { teammate: show(saved) }
      },
    }),
    defineTool({
      name: 'teammate_handoff',
      description: 'Give a task to one of your lasting helpers and get its answer. It doesn\'t see this conversation. teammate_manage lists them. When the owner names one with @ in the chat, it gets that by itself.',
      parameters: {
        toTeammateId: { type: 'string', required: true, description: 'Its id, not its name.' },
        task: { type: 'string', required: true },
        context: { type: 'string', description: 'What it has to know for that.' },
        background: { type: 'boolean', description: BACKGROUND },
      },
      execute: async (args, callCtx) => {
        const context = words(args.context)
        const from = callCtx.helperId === undefined ? {} : { fromTeammateId: callCtx.helperId }
        if (args.background === true) return beginBeside([String(args.task ?? ''), context].filter(Boolean).join('\n\n'), helpers.needTarget(String(args.toTeammateId ?? ''), from.fromTeammateId), callCtx)
        const result = await helpers.handOver({
          ...from,
          toTeammateId: String(args.toTeammateId ?? ''),
          task: String(args.task ?? ''),
          ...(context === '' ? {} : { context }),
          forSession: callCtx.sessionId,
          ...(callCtx.runId === undefined ? {} : { forRunId: callCtx.runId }),
          ...(callCtx.callId === undefined ? {} : { forCallId: callCtx.callId }),
          ...(callCtx.allowedTools === undefined ? {} : { allowedTools: callCtx.allowedTools }),
          ...(callCtx.signal === undefined ? {} : { signal: callCtx.signal }),
        })
        return { ...result, ...parts.sources.takeOver(callCtx.sessionId, result.reply) }
      },
    }),
    defineTool({
      name: 'step_change',
      description: 'For a step of yours that goes on beside this chat, because the owner wrote something meanwhile: see how far it is, tell the helper at work in it what the owner added, or take it back. Only while there is one.',
      parameters: {
        id: { type: 'string', required: true, description: 'The id that stands in the result of the step, such as step_12_0.' },
        do: { type: 'string', required: true, enum: ['look', 'say', 'stop'] },
        words: { type: 'string', description: 'With "say": what the owner said, in their words.' },
      },
      execute: (args, { sessionId }) => {
        if (args.do === 'say' && words(args.words) === '') throw new Error('Say in `words` what the owner added.')
        return steer(sessionId, words(args.id), args.do === 'say' || args.do === 'stop' ? args.do : 'look', words(args.words).slice(0, 4000))
      },
    }),
  ]
}
