/**
 * What a goal is, and what whoever works on it tells about it.
 * @module @nyx-os/agent/goals/types
 */

import type { FileChange, FileChangeState } from '@nyx-os/workspace'

/**
 * - `active`: she goes on with it by herself.
 * - `waiting`: nothing to do until `waitUntil`. That costs nothing.
 * - `asking`: only the owner can say how it goes on. `kind` and `why` say what is needed.
 * - `paused`: the owner put it aside.
 * - `done` and `dropped` are over.
 */
export type GoalStatus = 'active' | 'waiting' | 'asking' | 'paused' | 'done' | 'dropped'

/** Why the owner is asked: she needs something, a limit is reached, she gets nowhere, the second look says no, or it keeps failing. */
export type GoalQuestion = '' | 'stuck' | 'limit' | 'no-progress' | 'not-convinced' | 'failing' | 'unverified' | 'budget' | 'delivery'

export interface GoalFile {
  readonly path: string
  readonly size: number
  readonly sha256: string
}

/** The check is about these bytes, at this time. A model's opinion alone is not proof of a file. */
export interface GoalReceipt {
  readonly at: number
  readonly review: string
  readonly files: readonly GoalFile[]
  readonly missing: readonly string[]
}

export interface PreviousGoalReceipt extends GoalReceipt {
  readonly revision: number
}

export interface Goal {
  /** Restriction on work delegated by Nyx. Never persists an authority or lease. */
  readonly delegated?: boolean
  readonly revision: number
  readonly acceptedAt: number
  readonly archivedAt: number
  readonly receipt: GoalReceipt | null
  readonly files: readonly string[]
  readonly id: string
  readonly title: string
  /** What the owner wants, in their words, and what they added later. */
  readonly wish: string
  /** What is there or true when it is done. The second look goes by this. */
  readonly doneWhen: string
  readonly status: GoalStatus
  readonly question: GoalQuestion
  /** What she needs, or what she waits for. */
  readonly why: string
  /** No turn before this time. */
  readonly waitUntil: number
  /** Her own notes. Every turn begins with nothing but the goal and these. */
  readonly notes: string
  /** What came out, for the owner. */
  readonly result: string
  /** Zero means no task-level spending cap. Daily and bot limits still apply. */
  readonly limitUsd: number
  readonly limitTurns: number
  readonly usedUsd: number
  readonly turns: number
  /** Turns in a row that brought nothing new. */
  readonly idle: number
  /** How often the second look said that it isn't done. */
  readonly refused: number
  /** How often in a row a turn broke off for a passing reason. */
  readonly failures: number
  readonly priority: number
  /** The chat where it began, and where the result belongs. Empty when there is none. */
  readonly chat: string
  /** The lasting helper that works on it. Empty for Nyx herself. */
  readonly helper: string
  /** The only tools for it, with commas between, when whoever started it was limited to these. Empty for no limit. */
  readonly tools: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly workedAt: number
}

export type GoalEventKind = 'began' | 'turn' | 'ended' | 'claimed' | 'answer' | 'refused' | 'limits' | 'status' | 'receipt' | 'checked' | 'resolution' | 'delivery' | 'receipt-wait'

/** Something that happened with a goal. These are only ever added. */
export interface GoalEvent {
  readonly n: number
  readonly at: number
  readonly kind: GoalEventKind
  readonly text: string
}

export interface NewGoal {
  readonly delegated?: boolean
  /** Originating app outbox ID, for owner-submitted background work only. */
  readonly clientKey?: string
  readonly files?: readonly string[]
  readonly title: string
  readonly wish: string
  readonly doneWhen?: string
  readonly notes?: string
  readonly priority?: number
  /** Optional spending cap in USD explicitly requested by the owner. */
  readonly limitUsd?: number
  readonly chat?: string
  readonly helper?: string
  readonly tools?: ReadonlySet<string>
}

/** How a turn ended, in her own words. */
export interface GoalReport {
  readonly files?: readonly string[]
  readonly state: 'working' | 'waiting' | 'stuck' | 'done'
  /** For the owner: what she needs, what she waits for, or what came out. */
  readonly text: string
  readonly waitMinutes?: number
}

export interface GoalStep {
  /** A restart lost the outcome of a step that may have affected the outside world. */
  readonly unknownDelivery?: boolean
  readonly uncertainChange?: boolean
  /** Nyx's local assistant row and index. Model-generated identifiers can repeat. */
  readonly callId?: string
  readonly tool: string
  readonly input: string
  readonly output: string
  readonly ok: boolean
}

export interface GoalTurn {
  readonly delegated?: boolean
  readonly goalId: string
  readonly sessionId: string
  readonly message: string
  /** Everything in the message that somebody else may have written, for the shield. */
  readonly words: string
  /** Only what this goal is about, without the lines that stand in every message. */
  readonly about: string
  readonly maxSteps: number
  /** The second look only reads. */
  readonly onlyReads: boolean
  /** The turn before was refused by the second look or found nothing new, so somebody stronger should try. */
  readonly isRepair: boolean
  /** The lasting helper that does it. */
  readonly helper?: string
  /** No other tools than these. */
  readonly tools?: ReadonlySet<string>
  readonly signal: AbortSignal
  readonly onStep: (step: GoalStep) => void
}

/** Whoever does the work. The goals know nothing about models and conversations. */
export interface GoalWorker {
  /** Only the original service can say whether it has a durable identity to compare on retry. */
  retryable?(step: { sessionId: string, callId: string, tool: string }): boolean
  /** Fence the original SMTP connection only when no message body could have been submitted. */
  retireUnsubmittedMail?(step: { sessionId: string, callId: string, tool: string }): boolean
  /** Inspect only an already-authorized operation. After an owner review, consult the local journal only. */
  reconcile?(goal: Goal, sessionId: string, step: GoalStep, signal: AbortSignal, mode: 'local' | 'probe'): Promise<'accepted' | 'sent' | 'sent-copy' | 'confirmed' | 'scheduled' | 'pending' | undefined>
  /** Resolve a prepared operation without sending its contents back to the model. */
  inspectChange?(goal: Goal, step: GoalStep, plan: FileChange, signal: AbortSignal): Promise<FileChangeState>
  /** Check the actual output through the workspace. */
  inspect?(path: string, goal: Goal): Promise<GoalFile | undefined>
  /** @returns what she said at the end. It throws when the turn broke off. */
  turn(turn: GoalTurn): Promise<string>
  /** What a turn did that was cut off. What the shield knows about the text in it goes on with the goal. */
  takeUp(goalId: string, sessionId: string): readonly GoalStep[]
  /** Whether a turn could begin at all, or the money for today is used up. */
  isReady?(): boolean
  /** What a turn was worth: what the second look said, or whether it found anything new. */
  judged?(sessionId: string, verdict: GoalVerdict): void
  /** Words of the owner for the turn at work. `from` is the chat where they said them. @returns whether it hears them. */
  say?(words: { readonly sessionId: string, readonly text: string, readonly from?: string, readonly read: () => void }): boolean
  /** What the turn at work did last. */
  doing?(goalId: string, sessionId: string): readonly string[]
  /** What she wrote in a turn, with an address behind each source that only that turn knows. */
  link?(sessionId: string, text: string): string
  /** Write into the chat where the goal began. @returns whether that chat is still there. */
  tell?(goal: Goal, words: string): boolean
}

export type GoalVerdict = 'met' | 'not-yet' | 'new' | 'nothing-new'
