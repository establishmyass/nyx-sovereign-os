/**
 * The slot for coding agents: programs of others, such as Claude Code or Codex, that work on code by themselves. They
 * run apart from her. What they get is a copy of one project and a task, and never her memory or a key of hers.
 * @module @nyx-os/slots/coding
 */

import type { Readable, Writable } from 'node:stream'
import type { OwnersKey, SlotMaker } from '@nyx-os/kernel'

export const CODING_SLOT = 'coding-agents'

/** A program and what it gets besides what every program needs. */
export interface ProgramCall {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/** The program while it runs. */
export interface ProgramLine {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  readonly ended: Promise<{ readonly code: number, readonly problem?: string }>
  kill(): void
}

/** What an agent wants to do, before it does it. */
export interface AgentStep {
  /** `inside` changes nothing but its own copy of the project, or only looks. `other` is what nobody can tell. */
  readonly what: 'inside' | 'command' | 'other'
  /** In the agent's own words. */
  readonly title: string
  /** The command itself, where it is one. */
  readonly command: string
}

export type AgentEvent =
  | { readonly is: 'says', readonly text: string }
  | { readonly is: 'step', readonly title: string }
  /** What all of its work since the start has cost, as the agent itself counts it. */
  | { readonly is: 'cost', readonly usd: number }

export type AgentEnd = 'done' | 'stopped' | 'refused' | 'ran-out'

export interface AgentPlace {
  /** Opaque, process-local identity for this one job and caller. Never supplied by a model. */
  readonly continuity?: object
  /** The folder with the project, as the agent sees it. */
  readonly folder: string
  /** Empty when the owner signed in with the program's own sign-in. With an address, it counts only there and for this job. */
  readonly key: string
  /** Where the agent speaks with its provider instead of the usual address. The real key is put in there. Empty for sign-ins without a key. */
  readonly keyAddress: string
  /** Optional USD ceiling for a metered job. Omit when the owner has set no limit. */
  readonly usd?: number
  readonly start: (program: ProgramCall) => Promise<ProgramLine>
  readonly heard: (event: AgentEvent) => void
  /** Whether it may do this. The agent waits for the answer. */
  readonly mayI: (step: AgentStep) => Promise<boolean>
}

export interface AgentAtWork {
  /** True only after the native agent explicitly restored this job. */
  readonly resumed?: boolean
  /** Give it a task, and wait until it stops by itself or is stopped. */
  work(task: string, signal: AbortSignal): Promise<AgentEnd>
  close(): Promise<void>
}

export interface CodingAgent extends SlotMaker {
  /** Who gets the project to read, such as "Anthropic". */
  readonly company: string
  /** A key that costs money for each use. It is one for this agent alone. */
  readonly key: OwnersKey
  /** Where the key counts, for a program that takes another address for its provider. Required for paid use. The program never gets the key itself. */
  readonly provider?: {
    readonly origin: string
    /** Check the HTTP method and canonical, unescaped path before lending a credential. */
    readonly allows: (method: string, path: string) => boolean
    /** The header in which the provider wants the key. */
    readonly header: 'authorization' | 'x-api-key' | 'x-goog-api-key'
  }
  /** The program's own sign-in, for a plan that the owner pays for each month. */
  readonly signIn?: ProgramCall & {
    readonly plan: string
    /** The sites that its links may lead to. */
    readonly sites: readonly string[]
  }
  open(place: AgentPlace): Promise<AgentAtWork>
}

/** The agent wants to know who the owner is, and nobody has told it. */
export class NotSignedInError extends Error {}
