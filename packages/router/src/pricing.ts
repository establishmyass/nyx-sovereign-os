/**
 * Built-in per-1M-token USD pricing table.
 * @module @nyx-os/router/pricing
 */

import type {
  ModelPricingRule,
  SubscriptionPlanId,
} from './types.ts'

/** Static specification of one flat-rate subscription crown in the 5-Crown fleet. */
export interface SubscriptionCrownSpec {
  readonly plan: SubscriptionPlanId
  readonly label: string
  readonly provider: string
  readonly matchProviders: readonly string[]
  readonly primaryRoute: string
  readonly fastRoute: string
  readonly quotaMultiplier: number
}

/** Verified December-2026 subscription crowns and flat-rate coding plans mapped to `@nyx-os/llm` native routes. */
export const SUBSCRIPTION_CROWN_CATALOG: readonly SubscriptionCrownSpec[] = [
  {
    plan: 'claude-max',
    label: 'Claude Max',
    provider: 'anthropic',
    matchProviders: ['anthropic'],
    primaryRoute: 'anthropic/claude-opus-5-5',
    fastRoute: 'anthropic/claude-sonnet-5-5',
    quotaMultiplier: 1,
  },
  {
    plan: 'chatgpt-pro',
    label: 'ChatGPT Pro ($100)',
    provider: 'openai-codex',
    matchProviders: ['openai-codex', 'openai'],
    primaryRoute: 'openai-codex/gpt-6.2-astra',
    fastRoute: 'openai-codex/gpt-6.2-sol',
    quotaMultiplier: 1,
  },
  {
    plan: 'gemini-ultra',
    label: 'Gemini Ultra (5x)',
    provider: 'google',
    matchProviders: ['google', 'google-ai-ultra'],
    primaryRoute: 'google/gemini-4-neon',
    fastRoute: 'google/gemini-3.8-flash',
    quotaMultiplier: 5,
  },
  {
    plan: 'x-premium',
    label: 'X Premium',
    provider: 'xai',
    matchProviders: ['xai'],
    primaryRoute: 'xai/grok-4.7',
    fastRoute: 'xai/grok-4.6',
    quotaMultiplier: 1,
  },
  {
    plan: 'magpie-pool',
    label: 'Magpie Subscription Pool',
    provider: 'magpie',
    matchProviders: ['magpie', 'magpie-pool', 'magpie-gateway'],
    primaryRoute: 'magpie/group/smart',
    fastRoute: 'magpie/deepseek/deepseek-flash',
    quotaMultiplier: 4,
  },
  {
    plan: 'github-copilot',
    label: 'GitHub Copilot',
    provider: 'github-copilot',
    matchProviders: ['github-copilot', 'copilot'],
    primaryRoute: 'github-copilot/claude-opus-5.5',
    fastRoute: 'github-copilot/claude-haiku-5.5',
    quotaMultiplier: 2,
  },
  {
    plan: 'kimi-code',
    label: 'Kimi Code Plan',
    provider: 'kimi-code',
    matchProviders: ['kimi-code', 'kimi-code-cn'],
    primaryRoute: 'kimi-code/kimi-k3.1-pro',
    fastRoute: 'kimi-code/kimi-k2.7-code',
    quotaMultiplier: 2,
  },
  {
    plan: 'glm-coding-plan',
    label: 'GLM Coding Plan',
    provider: 'glm-coding',
    matchProviders: ['glm-coding', 'zai-coding'],
    primaryRoute: 'glm-coding/glm-5.4',
    fastRoute: 'glm-coding/glm-5.3-flash',
    quotaMultiplier: 2,
  },
  {
    plan: 'volcengine-coding-plan',
    label: 'Volcengine Ark Plan',
    provider: 'volcengine-coding',
    matchProviders: ['volcengine-coding', 'volcengine', 'ark'],
    primaryRoute: 'volcengine-coding/ark-code-latest',
    fastRoute: 'volcengine-coding/deepseek-v4.1-flash-1214',
    quotaMultiplier: 2,
  },
  {
    plan: 'qwen-token-plan',
    label: 'Qwen Token Plan',
    provider: 'qwen-token-plan',
    matchProviders: ['qwen-token-plan', 'bailian-token-plan'],
    primaryRoute: 'qwen-token-plan/qwen4-max',
    fastRoute: 'qwen-token-plan/qwen3.8-flash',
    quotaMultiplier: 2,
  },
]

const PC_GPU_PATTERN = /(?:^|[/:])(?:pc-gpu|ollama|vllm|sglang|lmstudio|local)(?:$|[/:])/i
/** Default per-1M-token USD estimates synced from Dec-23-2026 `models.dev` via `yetone/magpie`. */
export const DEFAULT_PRICING_RULES: readonly ModelPricingRule[] = [
  // Flat-rate gateways, coding plans, free tiers & local GPU routes ($0 marginal cash)
  { pattern: 'magpie/', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'github-copilot/', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'kimi-code/', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'glm-coding/', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'zai-coding/', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'volcengine-coding/', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'qwen-token-plan', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'tencent-token-plan', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'pc-gpu', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'ollama', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'lmstudio', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'vllm', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'sglang', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: ':free', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  { pattern: 'local', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 },
  // DeepSeek (Dec-2026 official rates)
  { pattern: 'deepseek-v4-pro', inputPerMillion: 0.66, outputPerMillion: 1.98, cacheReadPerMillion: 0.022 },
  { pattern: 'deepseek-v4.1-flash', inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.003 },
  { pattern: 'deepseek-v4-flash', inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.003 },
  { pattern: 'deepseek-flash', inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.003 },
  { pattern: 'deepseek-chat', inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.003 },
  { pattern: 'deepseek-reasoner', inputPerMillion: 0.55, outputPerMillion: 2.19, cacheReadPerMillion: 0.14 },
  // Anthropic
  { pattern: 'claude-fable-5-2', inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.2 },
  { pattern: 'claude-fable-5.2', inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.2 },
  { pattern: 'claude-opus-5-5', inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2 },
  { pattern: 'claude-opus-5.5', inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2 },
  { pattern: 'claude-sonnet-5-5', inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1 },
  { pattern: 'claude-sonnet-5.5', inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1 },
  { pattern: 'claude-haiku-5-5', inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.01 },
  { pattern: 'claude-haiku-5.5', inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.01 },
  // OpenAI
  { pattern: 'gpt-6-cyber', inputPerMillion: 20, outputPerMillion: 100, cacheReadPerMillion: 2 },
  { pattern: 'gpt-6.3-astra', inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.4 },
  { pattern: 'gpt-6.2-astra', inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.4 },
  { pattern: 'gpt-6-astra', inputPerMillion: 10, outputPerMillion: 50, cacheReadPerMillion: 1 },
  { pattern: 'gpt-6.2-sol', inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1 },
  { pattern: 'gpt-6.1-sol', inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1 },
  { pattern: 'gpt-6.1-terra', inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.05 },
  { pattern: 'gpt-6-luna', inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.01 },
  { pattern: 'gpt-5.3-codex', inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.2 },
  { pattern: 'gpt-5.6', inputPerMillion: 5, outputPerMillion: 30, cacheReadPerMillion: 0.5 },
  // Google Gemini
  { pattern: 'gemini-4-argon', inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2 },
  { pattern: 'gemini-4-carbon', inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2 },
  { pattern: 'gemini-4-neon', inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.15 },
  { pattern: 'gemini-4-hydrogen', inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.075 },
  { pattern: 'gemini-3.8-flash', inputPerMillion: 0.75, outputPerMillion: 3.75, cacheReadPerMillion: 0.075 },
  { pattern: 'gemini-3.5-flash-lite', inputPerMillion: 0.3, outputPerMillion: 2.5, cacheReadPerMillion: 0.03 },
  // xAI Grok
  { pattern: 'grok-4.7', inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.5 },
  { pattern: 'grok-4.6', inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.5 },
  { pattern: 'grok-4.3', inputPerMillion: 1.25, outputPerMillion: 2.5, cacheReadPerMillion: 0.2 },
  // Moonshot Kimi
  { pattern: 'kimi-k3.1-pro-highspeed', inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2 },
  { pattern: 'kimi-k3.1-pro', inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.2 },
  { pattern: 'kimi-k3', inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3 },
  { pattern: 'kimi-k2.7-code', inputPerMillion: 0.95, outputPerMillion: 4, cacheReadPerMillion: 0.19 },
  { pattern: 'kimi-for-coding', inputPerMillion: 0.95, outputPerMillion: 4, cacheReadPerMillion: 0.19 },
  // Z.ai / Zhipu GLM
  { pattern: 'glm-5.4', inputPerMillion: 1.4, outputPerMillion: 4.4, cacheReadPerMillion: 0.26 },
  { pattern: 'glm-5.3-flashx', inputPerMillion: 0.37, outputPerMillion: 1.25, cacheReadPerMillion: 0.075 },
  { pattern: 'glm-5.3-flash', inputPerMillion: 0.15, outputPerMillion: 0.5, cacheReadPerMillion: 0.03 },
  { pattern: 'glm-5.3', inputPerMillion: 1.4, outputPerMillion: 4.4, cacheReadPerMillion: 0.26 },
  // MiniMax
  { pattern: 'minimax-m3.1-flash', inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.015 },
  { pattern: 'minimax-m3', inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.06 },
  { pattern: 'minimax-m2.7', inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.06 },
  // Alibaba Qwen
  { pattern: 'qwen4-max', inputPerMillion: 1.5, outputPerMillion: 4.5, cacheReadPerMillion: 0.075 },
  { pattern: 'qwen3.8-omni-flash', inputPerMillion: 0.15, outputPerMillion: 0.47, cacheReadPerMillion: 0.016 },
  { pattern: 'qwen3.8-flash', inputPerMillion: 0.15, outputPerMillion: 0.47, cacheReadPerMillion: 0.016 },
  // Mistral
  { pattern: 'mistral-large-4', inputPerMillion: 0.7, outputPerMillion: 2.1, cacheReadPerMillion: 0.07 },
  { pattern: 'mistral-medium-2604', inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.15 },
  { pattern: 'mistral-small-2603', inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.015 },
]

const FALLBACK_PRICING: ModelPricingRule = {
  pattern: 'default',
  inputPerMillion: 1.0,
  outputPerMillion: 3.0,
  cacheReadPerMillion: 0.2,
}

/**
 * Resolve pricing rates for a provider and model pair, checking custom overrides first.
 * @param provider - route provider name.
 * @param model - model identifier.
 * @param customRules - user-supplied rules checked ahead of defaults.
 * @returns matched {@link ModelPricingRule}.
 */
export function resolveModelPricing(
  provider: string,
  model: string,
  customRules: readonly ModelPricingRule[] = [],
): ModelPricingRule {
  const haystack = `${provider}/${model}`.toLowerCase()
  for (const rule of customRules) {
    if (haystack.includes(rule.pattern.toLowerCase())) return rule
  }
  for (const rule of DEFAULT_PRICING_RULES) {
    if (haystack.includes(rule.pattern.toLowerCase())) return rule
  }
  return FALLBACK_PRICING
}

/**
 * Estimate USD cost for one call's token counts.
 * @param rule - resolved pricing rates.
 * @param inputTokens - prompt tokens (excluding cached read tokens when provider separates them).
 * @param outputTokens - completion tokens.
 * @param cacheReadTokens - cached prompt tokens.
 * @param cacheWriteTokens - ephemeral prompt cache creation tokens (billed at 1.25x input rate).
 * @returns estimated cost in USD rounded to 6 decimal places.
 */
export function estimateUsageCostUsd(
  rule: ModelPricingRule,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number = 0,
): number {
  const uncachedInput = Math.max(0, inputTokens)
  const total =
    (uncachedInput / 1_000_000) * rule.inputPerMillion
    + (Math.max(0, outputTokens) / 1_000_000) * rule.outputPerMillion
    + (Math.max(0, cacheReadTokens) / 1_000_000) * rule.cacheReadPerMillion
    + (Math.max(0, cacheWriteTokens) / 1_000_000) * (rule.inputPerMillion * 1.25)
  return Number(total.toFixed(6))
}

/**
 * Return whether `(provider, model)` points at a local PC GPU / zero-cost self-hosted server.
 * @param provider - route provider id.
 * @param model - model identifier.
 * @returns `true` for zero-marginal-cost PC GPU routes.
 */
export function isPcGpuRoute(provider: string, model: string): boolean {
  return PC_GPU_PATTERN.test(`${provider}/${model}`)
}

/**
 * Return whether `provider` is covered by one of the active flat-rate subscription plans.
 * @param provider - route provider id.
 * @param _model - model identifier (kept for forward-compatible per-model rules).
 * @param activePlans - configured flat-rate subscriptions.
 * @returns `true` when marginal cash cost is $0 under an active subscription.
 */
export function isSubscriptionCovered(
  provider: string,
  _model: string,
  activePlans: readonly SubscriptionPlanId[],
): boolean {
  if (activePlans.length === 0) return false
  const lower = provider.trim().toLowerCase()
  const activeSet = new Set(activePlans)
  for (const spec of SUBSCRIPTION_CROWN_CATALOG) {
    if (activeSet.has(spec.plan) && spec.matchProviders.includes(lower)) {
      return true
    }
  }
  return false
}
