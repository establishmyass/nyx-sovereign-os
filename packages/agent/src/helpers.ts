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
    throw new Error(`${helper.name} has used up the $${helper.dailyBudgetUsd.toFixed(2)} for today. You can change that under Helpers.`)
  }
}

export interface Handoff {
  readonly fromTeammateId?: string
  readonly toTeammateId: string
  readonly task: string
  readonly context?: string
  readonly hop?: number
  /** The conversation that this work is for. The helper may use no more than it, and knows what it has read. */
  readonly forSession?: string
  /** The run that waits for the answer. */
  readonly forRunId?: string
  readonly allowedTools?: ReadonlySet<string>
  readonly signal?: AbortSignal
}

export interface HandoffResult {
  readonly ok: boolean
  readonly teammateId: string
  readonly hop: number
  readonly reply: string
  readonly routeUsed: string
}

export class Helpers {
  private readonly parts: AgentParts
  private readonly chat: (req: AgentChatRequest) => Promise<AgentChatResult>
  /** Conversations in which a helper works now that has a limit of its own. */
  private readonly working = new Map<string, string>()

  constructor(parts: AgentParts, chat: (req: AgentChatRequest) => Promise<AgentChatResult>) {
    this.parts = parts
    this.chat = chat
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
    const helper = sessionId === undefined ? undefined : this.working.get(sessionId)
    if (helper !== undefined) this.parts.teammates.recordSpend(helper, costUsd)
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

  /** Give a task to a helper that stays, and wait for its answer. */
  async handOver(input: Handoff): Promise<HandoffResult> {
    const { teammates } = this.parts
    const hop = Math.max(1, input.hop ?? 1)
    if (hop > MAX_HOPS) throw new Error(`Teammate handoff hop ceiling exceeded (hop ${hop} > ${MAX_HOPS}).`)
    const target = teammates.get(input.toTeammateId)
    if (target === undefined) throw new Error(`Teammate "${input.toTeammateId}" not found.`)
    const from = input.fromTeammateId === undefined ? undefined : teammates.get(input.fromTeammateId)
    if (from !== undefined && from.handoffTargets.length > 0 && !from.handoffTargets.includes(target.id)) {
      throw new Error(`Handoff denied: "${from.id}" is not allowed to delegate to "${target.id}".`)
    }
    assertWithinBudget(target)
    const { text, routeUsed } = await this.chatFor(input.forSession, {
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
      maxSteps: 8,
      ...(input.forRunId === undefined ? {} : { forRunId: input.forRunId }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return { ok: true, teammateId: target.id, hop, reply: text, routeUsed }
  }
}
