/**
 * @module @nyx-os/coding/types
 */

export type JobState = 'working' | 'done' | 'stopped' | 'failed'

/** One task that an agent got, with what came out of it. */
export interface CodingJob {
  /** Such as `job_1f2e3d`. */
  readonly id: string
  /** The id of the agent, such as `claude`. */
  readonly agent: string
  /** The folder in her workspace. */
  readonly project: string
  readonly task: string
  /** The chat that it was given in. */
  readonly sessionId: string
  /** Stay linked to the chat that originally delegated the job, even after a follow-up. */
  readonly origin: string
  readonly state: JobState
  /** What the agent said at the end, or why it ended. Words of a stranger. */
  readonly report: string
  /** The branch with the work. Empty when nothing changed, or as long as it isn't back. */
  readonly branch: string
  /** Exact commit brought back, even if the branch moves later. */
  readonly commit: string
  /** What changed, file by file. */
  readonly changed: string
  /** What is worth knowing beside it, such as a step that was refused. */
  readonly note: string
  /** Estimated USD from verified provider usage. Outstanding reservations are kept separately. */
  readonly usd: number
  /** The commit that it was given, in the agent's copy. */
  readonly given: string
  readonly startedAt: number
  readonly endedAt: number
}
export type JobChange = { -readonly [Key in Exclude<keyof CodingJob, 'id'>]?: CodingJob[Key] }

/** An agent as the owner and she see it. */
export interface AgentView {
  readonly id: string
  readonly name: string
  readonly company: string
  readonly plan: string
  readonly key: { readonly name: string, readonly label: string, readonly page: string }
  readonly hasKey: boolean
  readonly isSignedIn: boolean
  readonly isReady: boolean
  readonly isWorking: boolean
}

/** What the sign-in of a program shows, and whether it still goes on. */
export interface SignInView {
  readonly agent: string
  readonly state: 'running' | 'done' | 'failed'
  /** What it says, without the signs that only a terminal understands. */
  readonly words: string
  /** Links of the company's own sites only. */
  readonly links: readonly string[]
}
