/**
 * Pure type definitions for `@nyx-os/sentinel`.
 * @module @nyx-os/sentinel/types
 */

/** Action selected by a declarative Sentinel policy rule. */
export type SentinelAction = 'allow' | 'ask' | 'deny'

/** Operator decision action resolving a pending approval card. */
export type ApprovalDecisionAction = 'approve' | 'trust' | 'deny'

/** User-supplied policy rule matched against a tool name and redacted serialized arguments. */
export interface SentinelRule {
  /** Regular expression tested against `execution.name`. */
  toolPattern: string
  /** Optional regular expression tested against serialized tool arguments. */
  argPattern?: string | undefined
  /** Decision applied when the rule matches. */
  action: SentinelAction
  /** Human-readable explanation recorded in the audit ledger and approval card. */
  reason: string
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
  readonly toolName: string
  readonly reason: string
  readonly expiresAt: number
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
