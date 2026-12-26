/**
 * Her tools for giving work to somebody else.
 * @module @nyx-os/agent/weapons/helper-tools
 */

import { randomUUID } from 'node:crypto'
import { defineTool, type NyxTool } from '@nyx-os/kernel'
import type { Helpers } from '../helpers.ts'
import type { AgentParts } from '../parts.ts'
import type { TeammateRecord, UpsertTeammateInput } from '../teammates.ts'
import { THINKS, readThinks, thinksOf, workFor } from '../thinking.ts'

const HOW_WELL = '"strong" for hard work, which costs more. "at home" only when the owner has a model on a computer of their own, and nothing may leave it.'

const show = ({ role, ...helper }: TeammateRecord): object => ({ ...helper, thinks: thinksOf(role) })

export function createHelperTools(parts: AgentParts, helpers: Helpers, saveHelper: (input: UpsertTeammateInput) => TeammateRecord): NyxTool[] {
  return [
    defineTool({
      name: 'subagent_delegate',
      description: 'Give a clear part of a job to a helper that works on its own and reports back. Several that you call at once work side by side. Say everything it needs, because it doesn\'t see this conversation. For the same question about several things, such as six phones, give each thing to a helper of its own, ask all of them for the same facts, and compare the reports.',
      parameters: {
        task: { type: 'string', required: true, description: 'What it does, what it needs to know for that, and what it brings back.' },
        thinks: { type: 'string', enum: THINKS, description: HOW_WELL },
        maxSteps: { type: 'integer', description: '6 without it, 12 at most.' },
      },
      execute: async (args, callCtx) => {
        const task = String(args.task ?? '')
        const result = await helpers.chatFor(callCtx.sessionId, {
          sessionId: `${callCtx.sessionId}:sub:${randomUUID().slice(0, 8)}`,
          ...(callCtx.runId === undefined ? {} : { parentRunId: callCtx.runId }),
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
      description: 'Create, change, list or remove helpers that stay: each with a name, a job, a chat with the owner, its own folder, the tools it may use and a daily limit. For one task now, subagent_delegate needs no such helper.',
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
      execute: (args) => {
        const op = String(args.op ?? 'list')
        if (op === 'list') return { teammates: parts.teammates.list().map(show) }
        if (op === 'delete') return { deleted: parts.teammates.delete(String(args.id ?? '')) }
        const known = parts.teammates.list()
        const old = known.find(helper => helper.id === args.id || helper.name.toLowerCase() === String(args.name ?? args.id ?? '').trim().toLowerCase())
        if (op === 'create' && old !== undefined) throw new Error(`There is a helper "${old.name}" already. Use op: update with the id ${old.id}, or another name.`)
        if (op === 'update' && old === undefined) throw new Error('There is no such helper. See op: list.')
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
      description: 'Give a task to one of your lasting helpers and get its answer. It doesn\'t see this conversation. teammate_manage lists them.',
      parameters: {
        fromTeammateId: { type: 'string', description: 'Only when you are a helper yourself: your id.' },
        toTeammateId: { type: 'string', required: true, description: 'Its id, not its name.' },
        task: { type: 'string', required: true },
        context: { type: 'string', description: 'What it has to know for that.' },
        hop: { type: 'integer', description: 'When the task was handed to you: one more than there.' },
      },
      execute: async (args, callCtx) => { const result = await helpers.handOver({
        ...(typeof args.fromTeammateId === 'string' && args.fromTeammateId.length > 0 ? { fromTeammateId: args.fromTeammateId } : {}),
        toTeammateId: String(args.toTeammateId ?? ''),
        task: String(args.task ?? ''),
        ...(typeof args.context === 'string' ? { context: args.context } : {}),
        hop: typeof args.hop === 'number' ? args.hop : 1,
        forSession: callCtx.sessionId,
        ...(callCtx.runId === undefined ? {} : { forRunId: callCtx.runId }),
        ...(callCtx.allowedTools === undefined ? {} : { allowedTools: callCtx.allowedTools }),
        ...(callCtx.signal === undefined ? {} : { signal: callCtx.signal }),
      }); return { ...result, ...parts.sources.takeOver(callCtx.sessionId, result.reply) } },
    }),
  ]
}
