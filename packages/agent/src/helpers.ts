/**
 * Work that goes to somebody beside her: a helper for one task, or one that stays. Each has a conversation of its own
 * and may use no more than the one that it works for.
 * @module @nyx-os/agent/helpers
 */

import { randomUUID } from 'node:crypto'
import type { AgentParts } from './parts.ts'
import type { TeammateRecord } from './teammates.ts'
import type { AgentChatRequest, AgentChatResult } from './types.ts'

const MAX_HOPS = 4

export function assertWithinBudget(helper: TeammateRecord | undefined): void {
  if (helper !== undefined && helper.dailyBudgetUsd > 0 && helper.spentTodayUsd >= helper.dailyBudgetUsd) {
    throw new Error(`${helper.name} has used up the $${helper.dailyBudgetUsd.toFixed(2)} for today. You can change that under Bots.`)
  }
}

export interface Handoff {
  /** The helper that hands it on. The program says so: a model could name another one to get around its limits. */
  readonly fromTeammateId?: string
  readonly toTeammateId: string
  readonly task: string
  readonly context?: string
  /** The conversation that this work is for. The helper may use no more than it, and knows what it has read. */
  readonly forSession?: string
  /** The run that waits for the answer. */
  readonly forRunId?: string
  readonly forCallId?: string
  readonly allowedTools?: ReadonlySet<string>
  readonly signal?: AbortSignal
}

export interface HandoffResult {
  readonly needsOwner?: string
  readonly notRun?: readonly string[]
  readonly ok: boolean
  readonly teammateId: string
  readonly hop: number
  readonly reply: string
  readonly routeUsed: string
}

export class Helpers {
  private readonly parts: AgentParts
  private readonly chat: (req: AgentChatRequest) => Promise<AgentChatResult>
  private readonly depthOf: (runId: string) => number
  /** Conversations in which a helper works now that has a limit of its own. */
  private readonly working = new Map<string, string>()

  /** `depthOf` counts how many wait for each other in the line that ends with a run, itself included. */
  constructor(parts: AgentParts, chat: (req: AgentChatRequest) => Promise<AgentChatResult>, depthOf: (runId: string) => number) {
    this.parts = parts
    this.chat = chat
    this.depthOf = depthOf
  }

  /** Whatever this conversation costs while the turn runs counts for its helper. */
  async countSpending<T>(sessionId: string, helperId: string | undefined, turn: () => Promise<T>): Promise<T> {
    if (helperId === undefined || this.parts.teammates.get(helperId) === undefined) return turn()
    this.working.set(sessionId, helperId)
    try {
      return await turn()
    } finally {
      this.working.delete(sessionId)
    }
  }

  noteSpending(sessionId: string | undefined, costUsd: number): void {
    // What a helper sends somebody else to do is its own expense, unless that one has a limit too.
    for (let id = sessionId ?? ''; id !== ''; id = id.slice(0, Math.max(0, id.lastIndexOf(':sub:')))) {
      const helper = this.working.get(id)
      if (helper === undefined) continue
      this.parts.teammates.recordSpend(helper, costUsd)
      return
    }
  }

  /** A turn that is part of another conversation. What the shield knows about outside text goes there and comes back. */
  async chatFor(forSession: string | undefined, req: AgentChatRequest & { readonly sessionId: string }): Promise<AgentChatResult> {
    const { sentinel } = this.parts
    if (forSession !== undefined) sentinel?.passMarks(forSession, req.sessionId)
    try {
      return await this.chat(req)
    } finally {
      if (forSession !== undefined) sentinel?.passMarks(req.sessionId, forSession)
    }
  }

  /** Work goes from hand to hand only so often. That is counted along the runs that wait for each other. */
  nextHop(forRunId: string | undefined): number {
    const hop = Math.max(1, forRunId === undefined ? 1 : this.depthOf(forRunId))
    if (hop > MAX_HOPS) throw new Error(`This work went through ${MAX_HOPS} hands already, so do it yourself, or say what is left to do.`)
    return hop
  }

  /** Whether one may give work to the other, and there is money for it. */
  needTarget(toTeammateId: string, fromTeammateId: string | undefined): TeammateRecord {
    const { teammates } = this.parts
    const target = teammates.get(toTeammateId)
    if (target === undefined) throw new Error(`There is no helper with the id "${toTeammateId}". teammate_manage lists them.`)
    const from = fromTeammateId === undefined ? undefined : teammates.get(fromTeammateId)
    if (fromTeammateId !== undefined && !from) throw new Error('This bot is no longer available.')
    if (from !== undefined && from.handoffTargets.length > 0 && !from.handoffTargets.includes(target.id)) {
      throw new Error(`${from.name} may not hand work on to ${target.name}. The owner decides that.`)
    }
    assertWithinBudget(target)
    return target
  }

  /** Give a task to a helper that stays, and wait for its answer. */
  async handOver(input: Handoff): Promise<HandoffResult> {
    const hop = this.nextHop(input.forRunId)
    const target = this.needTarget(input.toTeammateId, input.fromTeammateId)
    const { text, routeUsed, needsOwner, notRun } = await this.chatFor(input.forSession, {
      ...(input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools }),
      // It belongs to the conversation that it works for: what it costs, and how long its questions wait.
      sessionId: `${input.forSession === undefined ? 'tm' : `${input.forSession}:sub`}:${target.id}:${randomUUID().slice(0, 8)}`,
      teammateId: target.id,
      role: target.role,
      message: [
        `[Handoff hop ${hop}${input.fromTeammateId ? ` from ${input.fromTeammateId}` : ''}]`,
        input.context ? `Context:\n${input.context}` : '',
        `Task:\n${input.task}`,
      ].filter(Boolean).join('\n\n'),
      actor: `teammate:${target.id}`,
      ...(input.forRunId === undefined ? {} : { forRunId: input.forRunId }),
      ...(input.forCallId === undefined ? {} : { forCallId: input.forCallId }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return { ok: !needsOwner && !notRun, ...(notRun ? {notRun} : {}), ...(needsOwner ? {needsOwner} : {}), teammateId: target.id, hop, reply: text, routeUsed }
  }
}
