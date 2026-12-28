/**
 * Pure type definitions for `@nyx-os/router`.
 * @module @nyx-os/router/types
 */

import type { CatalogModelSpec, ReasoningEffort } from '@nyx-os/llm'

/** Per-1M-token USD pricing rates for one model matcher. */
export interface ModelPricingRule {
  /** Case-insensitive substring matched against the provider or model name. */
  pattern: string
  inputPerMillion: number
  outputPerMillion: number
  cacheReadPerMillion: number
  cacheWritePerMillion?: number
  longContext?: NonNullable<CatalogModelSpec['longContext']>
}

/** Configured model route names mapped to each workload tier. */
export interface ModelTierRoutes {
  fast: string
  standard: string
  deep: string
}

/** Aggregated usage and estimated USD spend for one provider/model pair on one UTC day. */
export interface ModelUsageRow {
  readonly day: string
  readonly provider: string
  readonly model: string
  readonly calls: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly costUsd: number
}

/** Summary of all model usage, and what is left of the daily limit, for one UTC day. */
export interface DailySpendSummary {
  readonly day: string
  readonly dailyBudgetUsd: number
  readonly totalCostUsd: number
  readonly heldUsd: number
  readonly remainingUsd: number | null
  readonly totalCalls: number
  readonly totalInputTokens: number
  readonly totalOutputTokens: number
  readonly totalCacheReadTokens: number
  readonly models: readonly ModelUsageRow[]
}

/** Persisted one-click routing profile ("方案") mapping all cognitive roles. */
export interface RoutingProfileRecord {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly builtIn: boolean
  readonly roles: Readonly<Record<ModelRoleId, { primaryRoute: string; fallbackRoute: string; priority: RoutingPriority }>>
  readonly updatedAt: number
}

/** Multi-objective routing priority inspired by vLLM Semantic Router (`vllm-project/semantic-router`). */
export type RoutingPriority =
  | 'balanced'
  | 'quality'
  | 'latency'
  | 'cost'

/** Temporary rolling-window cooldown applied after a 429 or quota error. */
export interface RouteCooldownEntry {
  readonly providerOrRoute: string
  readonly until: number
  readonly reason: string
}

/** Declarative cognitive role identifiers mapped to primary + fallback routes in SQLite. */
export const MODEL_ROLE_IDS = [
  'coordinator',
  'architect',
  'coder',
  'researcher',
  'vision-gui',
  'companion',
  'heartbeat-daemon',
] as const

export type ModelRoleId = (typeof MODEL_ROLE_IDS)[number]

/** Persisted routing rule for one declarative cognitive role. */
export interface RoleRouteEntry {
  readonly role: ModelRoleId
  readonly primaryRoute: string
  readonly fallbackRoute: string
  readonly priority: RoutingPriority
  readonly updatedAt: number
  /** The owner named this model themselves, so nothing takes its place. The others follow the newest version of their model. */
  readonly isByHand: boolean
  /** How hard it thinks, when the owner chose that. */
  readonly effort?: ReasoningEffort
}

/** Evaluated long-term performance of one model/effort arm for a kind of work. */
export interface RoutingArmInsight {
  readonly route: string
  readonly effort: ReasoningEffort
  readonly samples: number
  readonly successRate: number
  readonly chanceToKeepFloor: number
  readonly effectiveCostUsd: number
  readonly avgMs: number
  readonly eligible: boolean
}

/** Long-term adaptive routing summary for one kind of work. */
export interface RoutingWorkInsight {
  readonly kind: string
  readonly judged: number
  readonly needed: number
  readonly ready: boolean
  readonly priority: RoutingPriority
  readonly selected: { readonly route: string, readonly effort: ReasoningEffort, readonly reason: string }
  readonly arms: readonly RoutingArmInsight[]
}

/** Partial override applied when updating a role mapping. */
export interface RoleRoutePatch {
  readonly primaryRoute?: string
  readonly fallbackRoute?: string
  readonly priority?: RoutingPriority
  /** A new model counts as chosen by hand unless this says otherwise. */
  readonly isByHand?: boolean
  /** Empty for the usual one. */
  readonly effort?: ReasoningEffort | ''
}

/** December-2026 5-Crown + DeepSeek API default role matrix. */
export const DEFAULT_ROLE_ROUTES: readonly Omit<RoleRouteEntry, 'updatedAt' | 'isByHand'>[] = [
  {
    role: 'coordinator',
    primaryRoute: 'anthropic/claude-opus-5-6',
    fallbackRoute: 'google/gemini-4-neon',
    priority: 'balanced',
  },
  {
    role: 'architect',
    primaryRoute: 'anthropic/claude-fable-5-2',
    fallbackRoute: 'openai-codex/gpt-6.3-astra',
    priority: 'quality',
  },
  {
    role: 'coder',
    primaryRoute: 'anthropic/claude-sonnet-5-6',
    fallbackRoute: 'openai-codex/gpt-6.2-sol',
    priority: 'balanced',
  },
  {
    role: 'researcher',
    primaryRoute: 'xai/grok-4.7',
    fallbackRoute: 'google/gemini-4-neon',
    priority: 'balanced',
  },
  {
    role: 'vision-gui',
    primaryRoute: 'openai-codex/gpt-6.3-astra',
    fallbackRoute: 'google/gemini-4-neon',
    priority: 'balanced',
  },
  {
    role: 'companion',
    primaryRoute: 'google/gemini-4-neon',
    fallbackRoute: 'anthropic/claude-sonnet-5-6',
    priority: 'balanced',
  },
  {
    role: 'heartbeat-daemon',
    primaryRoute: 'deepseek/deepseek-flash',
    fallbackRoute: 'google/gemini-helium',
    priority: 'cost',
  },
]

