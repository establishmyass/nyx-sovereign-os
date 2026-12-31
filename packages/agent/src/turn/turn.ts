/**
 * One turn: a message, and everything until its answer is complete. It has five phases, each in a file of its own:
 *
 * 1. `prepare.ts` keeps the message and settles what stays the same for the whole turn.
 * 2. `request.ts` builds what the model reads for the next step.
 * 3. `stream.ts` reads the model's answer while it comes in, and stops it when the model is stuck.
 * 4. `finish.ts` writes the step down, runs the tools, and decides whether there is another step. What the owner writes
 *    meanwhile comes in between two steps, see `beside.ts`.
 * 5. `after.ts` does what follows once the answer stands.
 *
 * Steps 2 to 4 repeat until the answer is complete. What each phase may change stands in `Turn`.
 * @module @nyx-os/agent/turn/turn
 */

import type { LlmAttachment, LlmStreamRequest, LlmToolCall, ProviderParts } from '@nyx-os/llm'
import type { ModelRoleId } from '@nyx-os/router'
import type { LiveRun } from '../live-runs.ts'
import type { AgentParts, Route } from '../parts.ts'
import type { AgentSessionStore, SessionRecord, StoredMessageRecord } from '../session-store.ts'
import type { TeammateRecord } from '../teammates.ts'
import type { AgentChatEvent, AgentChatRequest, AgentChatResult } from '../types.ts'
import type { Reading } from './conversation.ts'
import type { RepeatedCalls } from './guards.ts'

/** Words that reach a turn from outside its own conversation. */
export interface Words {
  readonly text: string
  /** Called when they stand in the conversation. */
  readonly read?: () => void
}

export interface StepOutcome {
  readonly ok: boolean
  readonly isBlocked: boolean
  readonly output: string
  readonly files: readonly LlmAttachment[]
}

/** One tool call at work. */
export interface OpenStep {
  /** What she calls it by. It stays the same after a restart. */
  readonly id: string
  readonly call: LlmToolCall
  readonly callId: string
  readonly controller: AbortController
  done: Promise<void>
  /** Without one after the end, the step goes on after a restart. */
  outcome: StepOutcome | undefined
  isOver: boolean
  /** She doesn't wait for it any more. What becomes of it comes later. */
  isBeside: boolean
}

/** What a turn needs from around it. */
export interface TurnContext {
  readonly parts: AgentParts
  /** Write a message into the conversation of this turn. */
  keep(run: LiveRun, message: Parameters<AgentSessionStore['appendMessage']>[1]): StoredMessageRecord
  publish(run: LiveRun, req: AgentChatRequest, event: AgentChatEvent): void
  /** Until there is something to read for this turn. */
  written(run: LiveRun): Promise<void>
  /** What was said about this work somewhere else, and isn't read yet. */
  hasPassed(run: LiveRun): boolean
  takeUp(run: LiveRun): { readonly owners: readonly LiveRun[], readonly passed: readonly Words[] }
  /** An answer stands, but a step of the run is still open. */
  answered(run: LiveRun, req: AgentChatRequest, result: AgentChatResult, keep?: number): void
  helperOf(run: LiveRun): string | undefined
  mayWait(run: LiveRun): boolean
}

/** After a restart: how far the turn had come. */
export interface Resumed {
  readonly messageSaved: boolean
  readonly round: number
}

export interface Turn {
  readonly mission?: import('./mission.ts').Mission
  readonly run: LiveRun
  readonly req: AgentChatRequest
  readonly session: SessionRecord
  /** The lasting helper that answers in this conversation. */
  readonly helper: TeammateRecord | undefined
  /** Whose memory counts here. Somebody who works for a helper knows what that helper knows, and not more. */
  readonly reader: string | undefined
  readonly role: ModelRoleId
  /** Who wrote last. A plan can be at work when the owner writes. */
  actor: string
  readonly route: Route
  /** The message is the owner's own. */
  isOwners: boolean
  /** Messages of the owner from which nothing was learned yet. */
  asked: AgentChatRequest[]
  /** The owner's clock, where the conversation is private. */
  readonly timeZone: string | undefined
  /** When set, she sees only these tools and only these can run. */
  readonly allowedTools: ReadonlySet<string> | undefined
  readonly systemPrompt: string
  /** Grows with every message that the owner writes meanwhile. */
  maxSteps: number
  readonly signal: AbortSignal
  repeated: RepeatedCalls
  /** The tool with which she opens a message by its number. None where others can read along. */
  readonly opener: string | undefined
  /** She can put a part of the conversation aside. */
  readonly canFold: boolean
  readonly reading: Reading

  /** The tools that she sees in the step in progress. */
  shownTools: ReadonlySet<string> | undefined
  /** All tools that there were then. */
  toolsThere: ReadonlySet<string> | undefined
  /** Steps so far, the one in progress included. */
  steps: number
  /** Why this step has to be the last one. She reads it instead of getting more tools. */
  lastStepNote: string | undefined
  /** Answers in a row in which the model was stuck or said nothing. */
  lostAnswers: number
  text: string
  partial?: string
  partialShown?: number
  /** Owner requests still awaiting a decision when an independent branch kept going. */
  parkedOwners?: number
  thinking: string
  /** `text` isn't from her, because she said nothing. */
  saidNothing: boolean
  routeUsed: string
  /** She wrote something down herself, so nothing is guessed from the message afterwards. */
  hasRemembered: boolean
  hasLearned: boolean
  /** Lightweight per-turn telemetry for trailing step meter and prompt-cache keepalive. */
  readonly meter: TurnMeter
}

export interface TurnMeter {
  readonly startedAt: number
  readonly startedCostUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  lastCacheTokens: number
  lastContextTokens: number
  lastContextRoom: number
  lastRequest: LlmStreamRequest | undefined
}

/** What the model answered in one step. */
export interface Answer {
  readonly held?: boolean
  readonly text: string
  readonly thinking: string
  readonly calls: readonly LlmToolCall[]
  readonly stopReason: string
  /** What the provider wants back with the next step. */
  readonly providerParts?: ProviderParts
  /** She was stopped, because she repeated the same thing without end. */
  readonly wasStuck?: 'thinking' | 'text' | 'call'
}

/** Compact single-line meter for persisted context checkpoints and final-step wrap-up. */
export function formatTurnMeter(parts: AgentParts, turn: Turn): string {
  const meter = turn.meter
  const used = meter?.lastContextTokens ?? 0
  const room = Math.max(1, meter?.lastContextRoom ?? 1)
  const ctxPct = Math.min(100, Math.round((used / room) * 100))
  const totalIn = (meter?.inputTokens ?? 0) + (meter?.cacheReadTokens ?? 0)
  const cachePart = totalIn > 0 ? ` | cached ${Math.round(((meter?.cacheReadTokens ?? 0) / totalIn) * 100)}%` : ''
  const startedCost = meter?.startedCostUsd ?? 0
  const deltaUsd = Math.max(0, (parts.router?.dailySummary().totalCostUsd ?? startedCost) - startedCost)
  const costPart = deltaUsd > 0 ? ` | $${deltaUsd.toFixed(3)}` : ''
  const mins = (Math.max(0, Date.now() - (meter?.startedAt ?? Date.now())) / 60_000).toFixed(1)
  return `[meter] step ${turn.steps}${Number.isFinite(turn.maxSteps) ? '/'+turn.maxSteps : ''} | context ${ctxPct}% (${used}/${room} tok)${cachePart}${costPart} | ${mins}m`
}

export const resultOf = (turn: Turn): AgentChatResult => ({
  sessionId: turn.session.id,
  runId: turn.run.id,
  text: turn.text,
  thinking: turn.thinking,
  routeUsed: turn.routeUsed,
  steps: turn.steps,
  ...(turn.saidNothing ? { saidNothing: true } : {}),
})
