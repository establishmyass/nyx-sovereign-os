/**
 * Pure type definitions for `@nyx-os/router`.
 * @module @nyx-os/router/types
 */

/** Per-1M-token USD pricing rates for one model matcher. */
export interface ModelPricingRule {
  /** Case-insensitive substring matched against the provider or model name. */
  pattern: string
  inputPerMillion: number
  outputPerMillion: number
  cacheReadPerMillion: number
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

/** Summary of all model usage, remaining cash budget, and subscription API-value saved for one UTC day. */
export interface DailySpendSummary {
  readonly day: string
  readonly dailyBudgetUsd: number
  readonly totalCostUsd: number
  readonly subscriptionSavedUsd: number
  readonly remainingUsd: number | null
  readonly totalCalls: number
  readonly totalInputTokens: number
  readonly totalOutputTokens: number
  readonly totalCacheReadTokens: number
  readonly models: readonly ModelUsageRow[]
}

/** Flat-rate subscription crowns and coding plans wired into the sovereign fleet. */
export type SubscriptionPlanId =
  | 'claude-max'
  | 'chatgpt-pro'
  | 'gemini-ultra'
  | 'x-premium'
  | 'magpie-pool'
  | 'github-copilot'
  | 'kimi-code'
  | 'glm-coding-plan'
  | 'volcengine-coding-plan'
  | 'qwen-token-plan'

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
  | 'pc-gpu-preferred'
  | 'sovereign-local'

/** Live health metadata for one active subscription crown. */
export interface SubscriptionCrownStatus {
  readonly plan: SubscriptionPlanId
  readonly label: string
  readonly provider: string
  readonly primaryRoute: string
  readonly fastRoute: string
  readonly quotaMultiplier: number
  readonly cooldownUntil?: number
  readonly cooldownReason?: string
  readonly healthy: boolean
}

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
  'private-local',
] as const

export type ModelRoleId = (typeof MODEL_ROLE_IDS)[number]

/** Persisted routing rule for one declarative cognitive role. */
export interface RoleRouteEntry {
  readonly role: ModelRoleId
  readonly primaryRoute: string
  readonly fallbackRoute: string
  readonly priority: RoutingPriority
  readonly updatedAt: number
}

/** Partial override applied when updating a role mapping. */
export interface RoleRoutePatch {
  readonly primaryRoute?: string
  readonly fallbackRoute?: string
  readonly priority?: RoutingPriority
}

/** December-2026 5-Crown + DeepSeek API + zero-VPS-GPU PC bridge default role matrix. */
export const DEFAULT_ROLE_ROUTES: readonly Omit<RoleRouteEntry, 'updatedAt'>[] = [
  {
    role: 'coordinator',
    primaryRoute: 'anthropic/claude-opus-5-5',
    fallbackRoute: 'google/gemini-4-neon',
    priority: 'balanced',
  },
  {
    role: 'architect',
    primaryRoute: 'anthropic/claude-fable-5-2',
    fallbackRoute: 'openai-codex/gpt-6.2-astra',
    priority: 'quality',
  },
  {
    role: 'coder',
    primaryRoute: 'anthropic/claude-sonnet-5-5',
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
    primaryRoute: 'openai-codex/gpt-6.2-astra',
    fallbackRoute: 'google/gemini-4-neon',
    priority: 'balanced',
  },
  {
    role: 'companion',
    primaryRoute: 'google/gemini-4-neon',
    fallbackRoute: 'anthropic/claude-sonnet-5-5',
    priority: 'balanced',
  },
  {
    role: 'heartbeat-daemon',
    primaryRoute: 'deepseek/deepseek-flash',
    fallbackRoute: 'google/gemini-3.8-flash',
    priority: 'cost',
  },
  {
    role: 'private-local',
    primaryRoute: 'pc-gpu/local-model',
    fallbackRoute: 'pc-gpu/local-model',
    priority: 'sovereign-local',
  },
]

