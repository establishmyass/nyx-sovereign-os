/**
 * Bot management, delegation and background tasks.
 * @module @nyx-os/agent/weapons/helper-tools
 */

import { randomUUID } from 'node:crypto'
import { MACHINE_CHATS, workBot, defineTool, isOwnerActor, type NyxTool, type NyxToolCallContext } from '@nyx-os/kernel'
import type { NyxGoalsService } from '../goals/index.ts'
import { needOwner } from '../goals/tools.ts'
import type { Helpers } from '../helpers.ts'
import type { LiveRuns } from '../live-runs.ts'
import type { AgentParts } from '../parts.ts'
import { DEFAULT_BOT_TOOLS, toolsOfHelper, type TeammateRecord, type UpsertTeammateInput } from '../teammates.ts'
import { THINKS, readThinks, thinksOf, workFor } from '../thinking.ts'

const HOW_WELL = '"strong" for hard work, which costs more.'
const BACKGROUND = 'True for work of more than a few minutes. It goes on after your answer, you get back at once, and what comes out stands in this chat later.'
const words = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const botName = (value: unknown): string => words(value).replace(/\s+/g, ' ')
type Caller = Pick<NyxToolCallContext, 'sessionId' | 'actor' | 'helperId'>

/** What the owner reads before a helper that stays is made or gets more. Each part is one line, so that no job can write a limit of its own below it. */
const describeHelper = (args: Readonly<Record<string, unknown>>, old: TeammateRecord | undefined): string => {
  const line = (value: string): string => value.replace(/\s+/g, ' ')
  const tools = Array.isArray(args.allowedTools) ? args.allowedTools.map(String) : old?.allowedTools ?? DEFAULT_BOT_TOOLS
  const budget = typeof args.dailyBudgetUsd === 'number' ? args.dailyBudgetUsd : old?.dailyBudgetUsd ?? 0
  return [
    `Name: ${line(words(args.name) || old?.name || 'Helper')}`,
    `Job: ${line(words(args.personaPrompt) || old?.personaPrompt || 'none yet')}`,
    `May use: ${tools.length === 0 ? 'everything that Nyx may use' : line(tools.join(', '))}`,
    ...(budget > 0 || args.dailyBudgetUsd !== undefined ? [`Limit for a day: ${budget === 0 ? 'none' : `$${budget.toFixed(2)}`}`] : []),
  ].join('\n')
}

const show = ({ role, ...helper }: TeammateRecord): object => ({ ...helper, thinks: thinksOf(role) })

export function createHelperTools(parts: AgentParts, helpers: Helpers, steer: LiveRuns['steer'], saveHelper: (input: UpsertTeammateInput) => TeammateRecord, deleteHelper: (id: string) => boolean): NyxTool[] {
  /** Background work survives a restart and reports its result to this conversation. */
  const beginBeside = (task: string, helper: TeammateRecord | undefined, ctx: NyxToolCallContext): object => {
    needOwner(ctx)
    const goals = parts.abilities.isOn('projects') ? parts.kernel.get<NyxGoalsService>('goals') : undefined
    if (goals === undefined) throw new Error('Nothing can go on in the background here. Do it without "background".')
    // Never more than the helper may use, nor more than whoever sends it.
    const limit = helper === undefined ? undefined : toolsOfHelper(helper)
    const own = limit === undefined ? undefined : new Set([...limit, 'tool_search'])
    const tools = own === undefined || ctx.allowedTools === undefined ? own ?? ctx.allowedTools : new Set([...own].filter(name => ctx.allowedTools?.has(name)))
    const caller = workBot(ctx)
    const by = helper?.id ?? caller
    const title = task.replace(/\s+/g, ' ').slice(0, 80)
    const { id } = goals.begin({ delegated:true, title, wish: task, chat: ctx.sessionId, ...(by === undefined ? {} : { helper: by }), ...(tools === undefined ? {} : { tools }) })
    parts.sentinel?.passMarks(ctx.sessionId, `project:${id}`)
    return { started: true, id, note: 'It goes on by itself, as one of the goals. What comes out stands in this chat later. Say in a short sentence that it is under way.' }
  }
  const find = (args: Readonly<Record<string, unknown>>): TeammateRecord | undefined => parts.teammates.get(words(args.id))
  // Validate the actual caller before prompting and recheck the target after the owner answers.
  const invalid = (args: Readonly<Record<string, unknown>>, ctx: Caller): string | undefined => {
    const { op, allowedTools, handoffTargets, dailyBudgetUsd } = args
    if (op === 'list') return
    if (!isOwnerActor(ctx.actor) || ctx.helperId !== undefined || ctx.sessionId.startsWith('app-with-') || MACHINE_CHATS.test(ctx.sessionId) || (parts.store.getSession(ctx.sessionId)?.audience ?? 'private') !== 'private') {
      return 'Only the owner can manage bots in a private conversation with the main Nyx bot.'
    }
    if (op !== 'create' && op !== 'update' && op !== 'delete') return 'Choose create, list, update or delete.'
    if (op === 'create' && args.id !== undefined) return 'Omit id when creating a bot. Nyx assigns it.'
    const old = op === 'create' ? undefined : find(args)
    if (op !== 'create' && !old) return 'No bot has this id. Use op "list" to find it.'
    if (op === 'delete') return
    const name = botName(args.name ?? old?.name)
    const job = words(args.personaPrompt ?? old?.personaPrompt)
    if (!name || !job) return 'A bot needs a name and a job in `personaPrompt`. Work both out with the owner.'
    if (name.length > 40 || job.length > 8000 || /[\p{Cc}\p{Bidi_Control}]/u.test(name) || /[\p{Bidi_Control}]/u.test(job)) return 'Use a name up to 40 characters and a job up to 8000 characters, without hidden controls.'
    if (/^(?:primary|nyx)$/i.test(name) || name.toLowerCase() === parts.memory?.getPersona().agentName.toLowerCase()) return 'Choose a name distinct from the main bot.'
    if (parts.teammates.list().some(bot => bot.id !== old?.id && bot.name.toLowerCase() === name.toLowerCase())) return `There is a bot "${name}" already. Use op "list" to find its id.`
    if (dailyBudgetUsd !== undefined && (typeof dailyBudgetUsd !== 'number' || !Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd < 0)) return 'Enter a nonnegative daily budget in dollars.'
    if (args.thinks !== undefined && readThinks(args.thinks) === undefined) return 'Choose usual or strong.'
    if (allowedTools !== undefined && (!Array.isArray(allowedTools) || allowedTools.some(tool => typeof tool !== 'string' || !parts.tools?.get(tool)))) return 'Use an array of registered tool names in allowedTools.'
    if (handoffTargets !== undefined && (!Array.isArray(handoffTargets) || handoffTargets.some(id => typeof id !== 'string' || !parts.teammates.get(id)))) return 'Use an array of existing bot IDs in handoffTargets.'
    return undefined
  }
  return [
    defineTool({
      name: 'ask_nyx', behind: 'subagent_delegate',
      description: 'Ask the coordinating Nyx for a missing decision. No owner contact, extra privileges or actions. Never include private contents.',
      parameters: { question:{type:'string',required:true,description:'One short decision and a proposed safe option.'} },
      execute: (args,ctx) => {
        if (!ctx.delegated || !ctx.consultNyx) throw new Error('Only a live worker can consult its coordinator.')
        return ctx.consultNyx(words(args.question),ctx.signal)
      },
    }),
    defineTool({
      name: 'subagent_delegate',
      description: 'Give a clear part of a job to a helper that works on its own and reports back. Several that you call at once work side by side. A worker can ask Nyx for a decision and resume in the same call. Give it the full assignment including delivery. Say everything it needs, because it doesn\'t see this conversation. For the same question about several things, such as six phones, give each thing to a helper of its own, ask all of them for the same facts, and compare the reports.',
      parameters: {
        task: { type: 'string', required: true, description: 'What it does, what it needs to know for that, and what it brings back.' },
        thinks: { type: 'string', enum: THINKS, description: HOW_WELL },
        maxSteps: { type: 'integer', description: 'Optional explicit step budget. Omit for normal supervised work.' },
        background: { type: 'boolean', description: BACKGROUND },
      },
      execute: async (args, callCtx) => {
        const task = String(args.task ?? '')
        if (args.background === true && callCtx.delegated) throw new Error('Only Nyx can start detached work. Return the request to the coordinator.')
        if (args.background === true) return beginBeside(task, undefined, callCtx)
        helpers.nextHop(callCtx.runId)
        const result = await helpers.chatFor(callCtx.sessionId, {
          sessionId: `${callCtx.sessionId}:sub:${randomUUID().slice(0, 8)}`,
          ...(callCtx.runId === undefined ? {} : { parentRunId: callCtx.runId }),
          ...(callCtx.callId === undefined ? {} : { forCallId: callCtx.callId }),
          role: workFor(readThinks(args.thinks) ?? 'usual'),
          message: task,
          ...(typeof args.maxSteps==='number' && Number.isSafeInteger(args.maxSteps) && args.maxSteps>0 ? {maxSteps:args.maxSteps} : {}),
          actor: 'subagent',
          ...(callCtx.allowedTools === undefined ? {} : { allowedTools: callCtx.allowedTools }),
          ...(callCtx.signal === undefined ? {} : { signal: callCtx.signal }),
        })
        return { ok: !result.needsOwner && !result.notRun, ...(result.notRun ? {notRun:result.notRun} : {}), ...(result.needsOwner ? {needsOwner:result.needsOwner} : {}), routeUsed: result.routeUsed, steps: result.steps, ...parts.sources.takeOver(callCtx.sessionId, result.text) }
      },
    }),
    defineTool({
      name: 'teammate_manage',
      description: 'Manage persistent bots in the sidebar. When the owner asks Nyx to create a bot and its job is clear, call with op "create", a short name, personaPrompt and only the tools needed. The app asks for approval. Report success only after the tool succeeds. Each bot has one ongoing chat across devices. Use subagent_delegate for one-off tasks.',
      parameters: {
        op: { type: 'string', required: true, enum: ['create', 'list', 'update', 'delete'] },
        id: { type: 'string', description: 'For update and delete: from op: list.' },
        name: { type: 'string' },
        personaPrompt: { type: 'string', description: 'Its job, in full sentences to it. Nothing else says what it is.' },
        thinks: { type: 'string', enum: THINKS, description: HOW_WELL },
        allowedTools: { type: 'array', items: { type: 'string' }, description: 'Tool names, e.g. ["web_search", "web_fetch"] for research. New bots default to web, their library and memory, without workspace access. An explicit empty list grants all tools including shared workspace access.' },
        dailyBudgetUsd: { type: 'number', description: 'Omit unless the owner explicitly requests a daily USD cap or its removal (0). Omission keeps any existing cap. New bots have none.' },
        handoffTargets: { type: 'array', items: { type: 'string' }, description: 'Ids of the helpers to which it may hand work on. Without it, all.' },
      },
      missing: (args, ctx) => args && ctx ? invalid(args, ctx) : undefined,
      // Whoever stays, may use tools and costs money every day is the owner's to decide.
      needsYes: args => args.op === 'create' ? 'Nyx wants to create a persistent bot.'
        : args.op === 'update' && (args.allowedTools !== undefined || args.dailyBudgetUsd !== undefined || args.handoffTargets !== undefined) ? 'Nyx wants to change the tools or budget for a bot.' : undefined,
      describe: args => args.op === 'create' || args.op === 'update' ? describeHelper(args, args.op === 'update' ? find(args) : undefined) : undefined,
      execute: (args, ctx) => {
        const problem = invalid(args, ctx)
        if (problem) throw new Error(problem)
        if (args.op === 'list') {
          const bot = workBot(ctx)
          if (bot === undefined) return { teammates: parts.teammates.list().map(show) }
          const from = parts.teammates.get(bot)
          if (!from) throw new Error('This bot is no longer available.')
          return { teammates: parts.teammates.list().filter(item => item.id === bot || !from.handoffTargets.length || from.handoffTargets.includes(item.id))
            .map(item => item.id === bot ? show(item) : { id: item.id, name: item.name }) }
        }
        if (args.op === 'delete') return { deleted: deleteHelper(words(args.id)) }
        const old = args.op === 'update' ? find(args) : undefined
        const saved = saveHelper({
          ...(old === undefined ? {} : { id: old.id }),
          name: botName(args.name ?? old?.name),
          role: readThinks(args.thinks) === undefined ? old?.role ?? workFor('usual') : workFor(readThinks(args.thinks) ?? 'usual'),
          personaPrompt: String(args.personaPrompt ?? old?.personaPrompt ?? ''),
          ...(Array.isArray(args.allowedTools) ? { allowedTools: args.allowedTools.map(String) } : old ? {} : { allowedTools: DEFAULT_BOT_TOOLS }),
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
        const caller = workBot(callCtx)
        const from = caller === undefined ? {} : { fromTeammateId: caller }
        if (args.background === true && callCtx.delegated) throw new Error('Only Nyx can start detached work. Return the request to the coordinator.')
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
