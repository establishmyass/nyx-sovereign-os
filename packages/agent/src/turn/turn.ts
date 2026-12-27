/**
 * One turn: a message, and everything until its answer is complete. It has five phases, each in a file of its own:
 *
 * 1. `prepare.ts` keeps the message and settles what stays the same for the whole turn.
 * 2. `request.ts` builds what the model reads for the next step.
 * 3. `stream.ts` reads the model's answer while it comes in, and stops it when the model is stuck.
 * 4. `finish.ts` writes the step down, runs the tools, and decides whether there is another step.
 * 5. `after.ts` does what follows once the answer stands.
 *
 * Steps 2 to 4 repeat until the answer is complete. What each phase may change stands in `Turn`.
 * @module @nyx-os/agent/turn/turn
 */

import type { LlmToolCall, ProviderParts } from '@nyx-os/llm'
import type { ModelRoleId } from '@nyx-os/router'
import type { LiveRun } from '../live-runs.ts'
import type { AgentParts, Route } from '../parts.ts'
import type { AgentSessionStore, SessionRecord, StoredMessageRecord } from '../session-store.ts'
import type { TeammateRecord } from '../teammates.ts'
import type { AgentChatEvent, AgentChatRequest, AgentChatResult } from '../types.ts'
import type { Reading } from './conversation.ts'
import type { RepeatedCalls } from './guards.ts'

/** What a turn needs from around it. */
export interface TurnContext {
  readonly parts: AgentParts
  /** Write a message into the conversation of this turn. */
  keep(run: LiveRun, message: Parameters<AgentSessionStore['appendMessage']>[1]): StoredMessageRecord
  publish(run: LiveRun, req: AgentChatRequest, event: AgentChatEvent): void
}

/** After a restart: how far the turn had come. */
export interface Resumed {
  readonly messageSaved: boolean
  readonly round: number
}

export interface Turn {
  readonly run: LiveRun
  readonly req: AgentChatRequest
  readonly session: SessionRecord
  /** The lasting helper that answers in this conversation. */
  readonly helper: TeammateRecord | undefined
  /** Whose memory counts here. Somebody who works for a helper knows what that helper knows, and not more. */
  readonly reader: string | undefined
  readonly role: ModelRoleId
  readonly actor: string
  readonly route: Route
  /** The message is the owner's own. */
  readonly isOwners: boolean
  /** The owner's clock, where the conversation is private. */
  readonly timeZone: string | undefined
  /** When set, she sees only these tools and only these can run. */
  readonly allowedTools: ReadonlySet<string> | undefined
  readonly systemPrompt: string
  readonly maxSteps: number
  readonly signal: AbortSignal
  readonly repeated: RepeatedCalls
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
  thinking: string
  /** `text` isn't from her, because she said nothing. */
  saidNothing: boolean
  routeUsed: string
  /** She wrote something down herself, so nothing is guessed from the message afterwards. */
  hasRemembered: boolean
  hasLearned: boolean
}

/** What the model answered in one step. */
export interface Answer {
  readonly text: string
  readonly thinking: string
  readonly calls: readonly LlmToolCall[]
  readonly stopReason: string
  /** What the provider wants back with the next step. */
  readonly providerParts?: ProviderParts
  /** She was stopped, because she repeated the same thing without end. */
  readonly wasStuck?: 'thinking' | 'text' | 'call'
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
