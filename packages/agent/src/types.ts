/**
 * What the agent's parts and the packages around it tell each other.
 * @module @nyx-os/agent/types
 */

import type { LlmAttachment, LlmToolCall, ReasoningEffort } from '@nyx-os/llm'
import type { BrowserAddress } from '@nyx-os/browser'
import type { ModelRoleId } from '@nyx-os/router'
import type { PendingImApproval } from '@nyx-os/sentinel'
import type { PathConfinementMode, SandboxMode, Workspace } from '@nyx-os/workspace'
import type { ChatAudience } from './audience.ts'
import type { RunStatus } from './runs.ts'

export type AgentChatEvent =
  | { readonly type: 'session'; readonly sessionId: string; readonly route: string; readonly role: ModelRoleId; readonly teammateId?: string }
  | { readonly type: 'thinking-delta'; readonly delta: string }
  | { readonly type: 'text-delta'; readonly delta: string }
  | { readonly type: 'tool-start'; readonly call: LlmToolCall }
  | { readonly type: 'tool-end'; readonly call: LlmToolCall; readonly ok: boolean; readonly blocked?: boolean; readonly output: string }
  | { readonly type: 'resumed' }
  | { readonly type: 'status'; readonly status: RunStatus }
  | { readonly type: 'approval'; readonly approval: PendingImApproval }
  | { readonly type: 'approval-resolved'; readonly code: string; readonly status: string }
  | { readonly type: 'failed'; readonly status: RunStatus; readonly error: string }
  | { readonly type: 'done'; readonly sessionId: string; readonly text: string; readonly routeUsed: string; readonly steps: number }

/** Sent when an answer is complete. */
export interface FinishedAnswer {
  readonly runId: string
  readonly sessionId: string
  readonly actor: string
  readonly text: string
  /** A device was reading along. */
  readonly watched: boolean
}

export interface AgentChatResult {
  readonly sessionId: string
  readonly runId: string
  readonly text: string
  readonly thinking: string
  readonly routeUsed: string
  readonly steps: number
  /** She had to stop and said nothing about it, so `text` isn't from her. */
  readonly saidNothing?: boolean
}

/** Work that took longer than one answer may take. Nobody stopped it, so it counts as failed. */
export class TookTooLongError extends Error {
  constructor() {
    super('This took longer than one answer may take, so it was stopped. What was done until then stays done.')
    this.name = 'TookTooLongError'
  }
}

/** A run in this process, as a screen needs it to join in. */
export interface OpenRun {
  readonly runId: string
  readonly status: RunStatus
  readonly message: string
  readonly baseMessageId?: number
}

export interface AgentChatRequest {
  readonly sessionId?: string
  readonly message: string
  readonly attachments?: readonly LlmAttachment[]
  readonly role?: ModelRoleId
  readonly teammateId?: string
  readonly routeOverride?: string
  readonly reasoningEffort?: ReasoningEffort
  readonly maxSteps?: number
  readonly actor?: string
  /** Who can read the answer. Default `private`. See `audience.ts`. */
  readonly audience?: ChatAudience
  /** Limit the turn to these tools, for example when a limited helper hands work on. */
  readonly allowedTools?: ReadonlySet<string>
  /** Go on with this turn after a restart. For the owner's own messages, not for jobs that start again by themselves. */
  readonly durable?: boolean
  /** Take the place of the owner's last message, which has this id. Its files stay unless new ones come along. */
  readonly replaces?: number
  /** The owner said this in a voice call and will hear the answer. */
  readonly spoken?: boolean
  /** A key from the device that sent the message. Sending it again joins the first run. */
  readonly clientKey?: string
  readonly parentRunId?: string
  /** The run that waits for this one. While the owner is asked something here, no time passes there either. */
  readonly forRunId?: string
  readonly signal?: AbortSignal
  readonly onEvent?: (event: AgentChatEvent) => void
}

/** A run's request as it is kept on disk. */
export type StoredRequest = Omit<AgentChatRequest, 'signal' | 'onEvent' | 'clientKey' | 'forRunId' | 'allowedTools'> & { readonly allowedTools?: readonly string[] }

export interface NyxAgentOptions {
  readonly dbPath?: string
  /** Where she keeps files and runs programs. Without it, `workspaceRoot` on this computer. */
  readonly workspace?: Workspace
  readonly workspaceRoot?: string
  readonly skillsDir?: string
  readonly artifactsDir?: string
  /** Where her browser is. Without it, the debugging port of a browser on this computer. */
  readonly browser?: BrowserAddress
  /** Where files stay that the owner attaches. Without it she reads their text, and can't get at the file. */
  readonly receivedDir?: string
  readonly maxSteps?: number
  /** So long may she work on one message, not counting the time in which she waits for the owner. Two hours without it. */
  readonly maxWorkMs?: number
  readonly schedulerIntervalMs?: number
  readonly registerTools?: boolean
  readonly sandboxMode?: SandboxMode
  readonly confinementMode?: PathConfinementMode
  readonly toolLoadingMode?: 'all' | 'role-smart'
  readonly shareSecret?: string
  readonly autoCaptureMemory?: boolean
}

/** Chats where the messages come from helpers, projects and calls from outside, and not from the owner. */
export const MACHINE_CHATS = /^(?:tm|grp|mission|event):|:sub:/

/** The owner, in the app or through one of their own accounts on a chat app. */
export function isOwnerActor(actor: string): boolean {
  return actor === 'owner' || actor.startsWith('web-') || /^(?:telegram|whatsapp|slack|discord|feishu):/.test(actor)
}

/** Without the parts that can't be written down, or that the conversation keeps already. */
export function storable(req: AgentChatRequest, { withFiles }: { readonly withFiles: boolean }): StoredRequest {
  const { signal: _signal, onEvent: _onEvent, clientKey: _clientKey, forRunId: _forRunId, allowedTools, attachments, ...plain } = req
  return {
    ...plain,
    ...(withFiles && attachments !== undefined ? { attachments } : {}),
    ...(allowedTools === undefined ? {} : { allowedTools: [...allowedTools] }),
  }
}
