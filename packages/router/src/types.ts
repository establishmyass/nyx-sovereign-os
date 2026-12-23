/**
 * Pure type definitions for `@nyx-os/router`.
 * @module @nyx-os/router/types
 */

/** Workload tier recommended for routing a task across cheap/fast vs frontier models. */
export type ModelTier = 'fast' | 'standard' | 'deep'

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

/** Domain specialty routed to the strongest matching crown, elastic API, or PC GPU. */
export type WorkloadSpecialty =
  | 'coding-architecture'
  | 'math-and-gui'
  | 'multimodal-long-context'
  | 'realtime-pulse'
  | 'elastic-daemon'
  | 'private-pc-gpu'

/** Marginal cash billing mode applied to one routed request. */
export type BillingMode = 'subscription' | 'pc-gpu' | 'pay-per-token'

/** Multi-objective routing priority inspired by vLLM Semantic Router (`vllm-project/semantic-router`). */
export type RoutingPriority =
  | 'balanced'
  | 'quality'
  | 'latency'
  | 'cost'
  | 'pc-gpu-preferred'
  | 'sovereign-local'

/** Live health and specialty metadata for one active subscription crown. */
export interface SubscriptionCrownStatus {
  readonly plan: SubscriptionPlanId
  readonly label: string
  readonly provider: string
  readonly primaryRoute: string
  readonly fastRoute: string
  readonly specialty: WorkloadSpecialty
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

/** Specialty-aware route selection across subscriptions, local PC GPU, and DeepSeek API. */
export interface FleetRecommendation {
  readonly specialty: WorkloadSpecialty
  readonly selectedRoute: string
  readonly fallbackRoute: string
  readonly billingMode: BillingMode
  readonly pcGpuOnline: boolean
  readonly rationale: string
}

/** Multi-signal semantic prompt complexity assessment. */
export interface ComplexityAssessment {
  readonly score: number
  readonly tier: ModelTier
  readonly signals: readonly string[]
}

/** Tier classification returned by `recommendTier()`. */
export interface TierRecommendation {
  readonly tier: ModelTier
  readonly recommendedRoute: string
  readonly fallbackRoute: string
  readonly complexityScore: number
  readonly signals: readonly string[]
  readonly reason: string
}

/** Empirical UCB1 bandit arm metrics for one model route. */
export interface BanditArmStats {
  readonly route: string
  readonly pulls: number
  readonly rewardSum: number
  readonly meanReward: number
  readonly avgLatencyMs: number
  readonly updatedAt: number
}

/** Selection decision produced by the UCB1 quality-per-dollar bandit. */
export interface BanditSelection {
  readonly selectedRoute: string
  readonly ucbScore: number
  readonly reason: string
  readonly arms: readonly BanditArmStats[]
}

/** Budget-aware multi-objective cascade routing plan (primary route + escalation route). */
export interface CascadePlan {
  readonly taskComplexity: number
  readonly signals: readonly string[]
  readonly primaryTier: ModelTier
  readonly primaryRoute: string
  readonly escalationRoute: string
  readonly budgetConstrained: boolean
  readonly priority?: RoutingPriority
  readonly specialty?: WorkloadSpecialty
  readonly billingMode?: BillingMode
  readonly pcGpuOnline?: boolean
  readonly rationale: string
}

/** Plugin configuration for {@link ModelRouterService}. */
export interface ModelRouterConfig {
  /** SQLite file path for the spend ledger, or `:memory:` for ephemeral testing. */
  dbPath: string
  /** Daily USD spend cap (`0` disables the budget firewall). */
  dailyBudgetUsd: number
  /** Percentage of `dailyBudgetUsd` triggering a one-per-day high-urgency Proactive Pulse alert. */
  warnPercent: number
  /** Block requests over `dailyBudgetUsd` when true; otherwise block only auxiliary background calls. */
  hardStopOverBudget: boolean
  /** Custom pricing overrides evaluated ahead of the built-in catalog. */
  customPricing: ModelPricingRule[]
  /** Preferred model routes for each workload tier. */
  tiers: ModelTierRoutes
  /** Local zero-egress PC GPU route used when routing priority is `sovereign-local` or `pc-gpu-preferred`. */
  localRoute?: string | undefined
  /** Active flat-rate subscriptions billed at $0 against the daily cash cap. */
  subscriptions?: SubscriptionPlanId[] | undefined
  /** Default cooldown duration in ms after a provider 429 or quota failure (default 15 min). */
  cooldownDefaultMs?: number | undefined
  /** Register router tools when `kernel.tools` is mounted. */
  registerTools: boolean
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

