/**
 * Pure type definitions for `@nyx-os/sentinel`.
 * @module @nyx-os/sentinel/types
 */

/** Action selected by a declarative Sentinel policy rule. */
export type SentinelAction = 'allow' | 'ask' | 'deny'

/** Operator decision action resolving a pending approval card. */
export type ApprovalDecisionAction = 'approve' | 'trust' | 'deny'

/** What a policy rule looks at. Every condition that is present must hold. */
export interface SentinelMatcher {
  /** Regular expression tested against `execution.name`. */
  toolPattern: string
  /** Optional regular expression tested against serialized tool arguments. */
  argPattern?: string | undefined
  /** Top-level arguments that must equal one of these values. */
  argEquals?: Readonly<Record<string, readonly (string | number | boolean)[]>> | undefined
  /** Top-level arguments that must be present and not blank. */
  argPresent?: readonly string[] | undefined
  /** Name of a path argument. Matches when it points outside the workspace or into a `.git` folder. */
  pathOutsideWorkspace?: string | undefined
  /** Name of a path argument. Matches when it points outside the workspace. Without it, the step stays in there. */
  readsOutside?: string | undefined
  /** Name of a command argument. Matches when the command only shows the state of the computer. */
  looksOnly?: string | undefined
  /** Name of a command argument. Matches when the command hands something to other people. */
  sendsOut?: string | undefined
  /** Matches tools that declare `runsCommands`. */
  runsCommands?: true | undefined
}

/** User-supplied policy rule matched against a tool name and its arguments. */
export interface SentinelRule extends SentinelMatcher {
  /** Decision applied when the rule matches. */
  action: SentinelAction
  /** Human-readable explanation recorded in the audit ledger and approval card. */
  reason: string
  /** Of each group the first rule that matches counts. When groups differ, the strictest one does. */
  group?: string | undefined
}

/** Rules that the owner sets together, such as "Run commands on the server". */
export interface PolicyGroup {
  readonly id: string
  readonly label: string
  readonly defaultAction: SentinelAction
  /** Checked in order. An `exempt` matcher lets the call through before the later ones see it. */
  readonly rules: readonly (SentinelMatcher & { readonly exempt?: true })[]
  readonly reason: string
  /** Its steps reach other people. Without a choice of its own it follows the owner's one choice for all such steps. */
  readonly isOutside?: true
  /** For a workspace that is apart from Nyx's memory and keys. The group is hers there, so it is allowed unless the owner says otherwise. */
  readonly whenSeparate?: { readonly label: string } | 'hidden'
  /** Such a step can do anything where no walls stand around it, also answer her own questions. So there it is never on "Always". */
  readonly needsWalls?: true
  /** No choice for the settings page. */
  readonly isHidden?: true
}

/** What counts for a group now. */
export interface PolicyChoice {
  readonly id: string
  readonly label: string
  readonly choice: SentinelAction
  readonly isOutside: boolean
  /** The owner chose something for this group itself. */
  readonly isOwn: boolean
  /** Nothing to choose for the owner. */
  readonly isHidden: boolean
  /** Whether "Always" can count for this group here. */
  readonly mayAlways: boolean
}

/** Target IM chat receiving Sentinel approval cards when no session-bound chat resolves. */
export interface SentinelOwnerChat {
  /** Satori bot id (for example `telegram:123456789`). */
  bot: string
  /** Platform chat id owned by the operator. */
  chatId: string
}

/** Time-bounded trust lease permitting one tool inside one session without repeated approval prompts. */
export interface TrustLease {
  readonly sessionId: string
  readonly toolName: string
  readonly expiresAt: number
  readonly grantedBy: string
  readonly grantedAt?: number
}

/** Immutable entry appended to the SHA-256 hash-chained audit ledger. */
export interface AuditEntry {
  readonly seq: number
  readonly timestamp: number
  readonly sessionId: string
  readonly toolName: string
  readonly decision: string
  readonly actor: string
  readonly reason: string
  readonly prevHash: string
  readonly entryHash: string
}

/** Verification outcome across every row in the hash-chained audit ledger. */
export interface AuditVerifyResult {
  readonly ok: boolean
  readonly count: number
  readonly brokenAtSeq?: number
  readonly detail?: string
}

/** Snapshot of one pending IM/Web approval request awaiting decision. */
export interface PendingImApproval {
  readonly code: string
  readonly sessionId: string
  readonly runId?: string
  readonly toolName: string
  readonly reason: string
  readonly createdAt?: number
  readonly expiresAt: number
  /** The exact action, with known secrets masked. */
  readonly detail: string
  /** Whether "don't ask again for a while" may be offered. */
  readonly canTrust?: boolean
  /** Only a device that the owner connected with the server can say yes, by signing `detail` as it stands. */
  readonly needsDevice?: boolean
}

/** Plugin configuration for {@link SentinelService}. */
export interface SentinelConfig {
  /** SQLite file path for the audit ledger, or `:memory:` for ephemeral testing. */
  auditDbPath: string
  /** Maximum tool invocations permitted per rolling window before the circuit breaker trips. */
  maxCallsPerWindow: number
  /** Rolling window duration in milliseconds for the circuit breaker. */
  windowMs: number
  /** Ordered declarative policy rules evaluated on `tools/pre-execute`. */
  rules: SentinelRule[]
  /** Optional fallback IM chat where approval cards are delivered. */
  ownerChat?: SentinelOwnerChat | undefined
  /** Sender platform user ids permitted to decide approval cards. Empty permits any user in an admitted chat. */
  allowedApproverUsers: string[]
  /** Milliseconds an approval prompt waits before failing closed to `unavailable`. */
  approvalTimeoutMs: number
  /** Duration of a granted trust lease in milliseconds (default 15 minutes). */
  trustLeaseDurationMs?: number | undefined
  /** Enable Google DeepMind CaMeL taint tracking and Microsoft Spotlighting framing (default true). */
  enableCamelShield?: boolean | undefined
  /** Escalate privileged sinks on ANY unexpired untrusted read even when no injection heuristic fired (default false). */
  strictCamelTaint?: boolean | undefined
  /** Gate external egress sinks when private data access and untrusted input co-occur (default true). */
  enableLethalTrifecta?: boolean | undefined
  /** Wrap untrusted external text outputs in Spotlighting boundary markers (default true). */
  spotlightUntrustedOutputs?: boolean | undefined
  /** Lifetime in milliseconds of a per-session CaMeL taint window (default 10 minutes). */
  taintWindowMs?: number | undefined
  /** Register the read-only `sentinel_status` tool when `ctx.tools` is mounted. */
  registerTools: boolean
}
