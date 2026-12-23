/**
 * Built-in per-1M-token USD pricing table and workload tier classifier.
 * @module @nyx-os/router/pricing
 */

import type {
  ComplexityAssessment,
  ModelPricingRule,
  ModelTier,
  ModelTierRoutes,
  SubscriptionPlanId,
  TierRecommendation,
  WorkloadSpecialty,
} from './types.ts'

/** Static specification of one flat-rate subscription crown in the 5-Crown fleet. */
export interface SubscriptionCrownSpec {
  readonly plan: SubscriptionPlanId
  readonly label: string
  readonly provider: string
  readonly matchProviders: readonly string[]
  readonly primaryRoute: string
  readonly fastRoute: string
  readonly specialty: WorkloadSpecialty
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
    specialty: 'coding-architecture',
    quotaMultiplier: 1,
  },
  {
    plan: 'chatgpt-pro',
    label: 'ChatGPT Pro ($100)',
    provider: 'openai-codex',
    matchProviders: ['openai-codex', 'openai'],
    primaryRoute: 'openai-codex/gpt-6.2-astra',
    fastRoute: 'openai-codex/gpt-6.2-sol',
    specialty: 'math-and-gui',
    quotaMultiplier: 1,
  },
  {
    plan: 'gemini-ultra',
    label: 'Gemini Ultra (5x)',
    provider: 'google',
    matchProviders: ['google', 'google-ai-ultra'],
    primaryRoute: 'google/gemini-4-neon',
    fastRoute: 'google/gemini-3.8-flash',
    specialty: 'multimodal-long-context',
    quotaMultiplier: 5,
  },
  {
    plan: 'x-premium',
    label: 'X Premium',
    provider: 'xai',
    matchProviders: ['xai'],
    primaryRoute: 'xai/grok-4.7',
    fastRoute: 'xai/grok-4.6',
    specialty: 'realtime-pulse',
    quotaMultiplier: 1,
  },
  {
    plan: 'magpie-pool',
    label: 'Magpie Subscription Pool',
    provider: 'magpie',
    matchProviders: ['magpie', 'magpie-pool', 'magpie-gateway'],
    primaryRoute: 'magpie/group/smart',
    fastRoute: 'magpie/deepseek/deepseek-flash',
    specialty: 'coding-architecture',
    quotaMultiplier: 4,
  },
  {
    plan: 'github-copilot',
    label: 'GitHub Copilot',
    provider: 'github-copilot',
    matchProviders: ['github-copilot', 'copilot'],
    primaryRoute: 'github-copilot/claude-opus-5.5',
    fastRoute: 'github-copilot/claude-haiku-5.5',
    specialty: 'coding-architecture',
    quotaMultiplier: 2,
  },
  {
    plan: 'kimi-code',
    label: 'Kimi Code Plan',
    provider: 'kimi-code',
    matchProviders: ['kimi-code', 'kimi-code-cn'],
    primaryRoute: 'kimi-code/kimi-k3.1-pro',
    fastRoute: 'kimi-code/kimi-k2.7-code',
    specialty: 'coding-architecture',
    quotaMultiplier: 2,
  },
  {
    plan: 'glm-coding-plan',
    label: 'GLM Coding Plan',
    provider: 'glm-coding',
    matchProviders: ['glm-coding', 'zai-coding'],
    primaryRoute: 'glm-coding/glm-5.4',
    fastRoute: 'glm-coding/glm-5.3-flash',
    specialty: 'coding-architecture',
    quotaMultiplier: 2,
  },
  {
    plan: 'volcengine-coding-plan',
    label: 'Volcengine Ark Plan',
    provider: 'volcengine-coding',
    matchProviders: ['volcengine-coding', 'volcengine', 'ark'],
    primaryRoute: 'volcengine-coding/ark-code-latest',
    fastRoute: 'volcengine-coding/deepseek-v4.1-flash-1214',
    specialty: 'coding-architecture',
    quotaMultiplier: 2,
  },
  {
    plan: 'qwen-token-plan',
    label: 'Qwen Token Plan',
    provider: 'qwen-token-plan',
    matchProviders: ['qwen-token-plan', 'bailian-token-plan'],
    primaryRoute: 'qwen-token-plan/qwen4-max',
    fastRoute: 'qwen-token-plan/qwen3.8-flash',
    specialty: 'multimodal-long-context',
    quotaMultiplier: 2,
  },
]

const PC_GPU_PATTERN = /(?:^|[/:])(?:pc-gpu|ollama|vllm|sglang|lmstudio|local)(?:$|[/:])/i
const GUI_MATH_HINTS = new RegExp(
  '\\b(skydive|gui|desktop|screenshot|click|drag|window|canvas|cursor|equation|'
  + 'integral|matrix|bayesian|lemma|theorem|proof)\\b|点击|桌面|屏幕|截图|证明|定理',
  'i',
)
const MULTIMODAL_LONG_HINTS = new RegExp(
  '\\b(video|audio|pdf|multimodal|image|vision|1m|million|entire repo|whole codebase|'
  + 'codebase digest|long document)\\b|视频|音频|长文档|多模态|全库|整库',
  'i',
)
const REALTIME_PULSE_HINTS = new RegExp(
  '\\b(twitter|x\\.com|breaking news|latest trend|realtime|real-time|live feed|'
  + 'social sentiment|banter)\\b|实时|热点|推特|舆情|新闻|热搜',
  'i',
)
const DAEMON_HINTS = /\b(heartbeat|cron|dream|digest|watchdog|batch|background|classify|tag|title|ping)\b|心跳|巡检|批处理|简报|分类/i
const PRIVATE_LOCAL_HINTS = /\b(private only|zero-egress|pc gpu|local gpu|offline only|no cloud)\b|仅本地|不出域|断网|本地显卡/i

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

const FAST_HINTS = /\b(classify|summarize|summary|tag|title|heartbeat|ping|remind|translate|format|extract|简报|摘要|分类|提醒|翻译)\b/i
const DEEP_HINTS = new RegExp(
  '\\b(architect|architecture|security|audit|refactor|debug|proof|theorem|'
  + 'migrate|strategy|incident|vulnerability|threat|漏洞|审计|架构|重构|排查|深度)\\b',
  'i',
)
const CODE_HINTS = /```|\b(function|class|interface|async|SELECT|CREATE TABLE|Dockerfile|nginx|systemd|regex)\b/i
const MATH_HINTS = new RegExp(
  '\\b(equation|integral|matrix|probability|bayesian|eigenvalue|big-o|'
  + 'complexity|bound|invariant|lemma|theorem|proof)\\b|∑|∫|∀|∃',
  'i',
)
const MULTI_STEP_HINTS = /\b(step\s+by\s+step|end-to-end|trade-?off|compare|design|plan|multi-stage|orchestrate|rollback|verify)\b/i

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
 * Estimate multi-signal task complexity in `[0, 1]` using vLLM Semantic Router heuristics.
 * @param taskDescription - concise task or prompt text.
 * @returns complexity score, matched signals, and mapped tier.
 */
export function estimateTaskComplexity(taskDescription: string): ComplexityAssessment {
  const text = taskDescription.trim()
  const signals: string[] = []
  let score = 0.3

  if (DEEP_HINTS.test(text)) {
    score += 0.35
    signals.push('deep_domain_keywords')
  }
  if (CODE_HINTS.test(text)) {
    score += 0.14
    signals.push('code_or_ast_structure')
  }
  if (MATH_HINTS.test(text)) {
    score += 0.22
    signals.push('formal_math_or_proof')
  }
  if (MULTI_STEP_HINTS.test(text)) {
    score += 0.12
    signals.push('multi_step_orchestration')
  }
  if (text.length > 600) {
    score += 0.3
    signals.push('long_context_constraint')
  } else if (text.length > 260) {
    score += 0.1
    signals.push('medium_context')
  }
  if (FAST_HINTS.test(text) && text.length < 240 && !DEEP_HINTS.test(text)) {
    score -= 0.22
    signals.push('fast_utility_intent')
  }

  const clamped = Number(Math.max(0, Math.min(1, score)).toFixed(4))
  let tier: ModelTier = 'standard'
  if (DEEP_HINTS.test(text) || text.length > 600 || clamped >= 0.58) {
    tier = 'deep'
  } else if ((FAST_HINTS.test(text) && text.length < 240) || clamped < 0.25) {
    tier = 'fast'
  }
  return { score: clamped, tier, signals }
}

/**
 * Recommend an optimal BYOM model tier and escalation fallback for a task description.
 * @param taskDescription - concise description of the work.
 * @param tiers - configured route identifiers per tier.
 * @returns recommended tier, route, fallback escalation route, complexity score, and rationale.
 */
export function classifyWorkloadTier(taskDescription: string, tiers: ModelTierRoutes): TierRecommendation {
  const assessment = estimateTaskComplexity(taskDescription)
  if (assessment.tier === 'deep') {
    return {
      tier: 'deep',
      recommendedRoute: tiers.deep,
      fallbackRoute: tiers.deep,
      complexityScore: assessment.score,
      signals: assessment.signals,
      reason: 'High-stakes reasoning, architecture, security, formal logic, or long multi-constraint task.',
    }
  }
  if (assessment.tier === 'fast') {
    return {
      tier: 'fast',
      recommendedRoute: tiers.fast,
      fallbackRoute: tiers.standard,
      complexityScore: assessment.score,
      signals: assessment.signals,
      reason: 'Lightweight classification, summary, translation, or heartbeat task suited for fast low-cost models.',
    }
  }
  return {
    tier: 'standard',
    recommendedRoute: tiers.standard,
    fallbackRoute: tiers.deep,
    complexityScore: assessment.score,
    signals: assessment.signals,
    reason: 'General personal assistant or engineering task suited for the balanced primary model.',
  }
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

/**
 * Classify a task description into its strongest 5-Crown / PC-GPU / elastic-API specialty.
 * @param taskDescription - concise task or prompt description.
 * @returns inferred {@link WorkloadSpecialty}.
 */
export function detectWorkloadSpecialty(taskDescription: string): WorkloadSpecialty {
  const text = taskDescription.trim()
  if (PRIVATE_LOCAL_HINTS.test(text)) return 'private-pc-gpu'
  if (GUI_MATH_HINTS.test(text)) return 'math-and-gui'
  if (MULTIMODAL_LONG_HINTS.test(text)) return 'multimodal-long-context'
  if (REALTIME_PULSE_HINTS.test(text)) return 'realtime-pulse'
  if (DAEMON_HINTS.test(text) && text.length < 260) return 'elastic-daemon'
  return 'coding-architecture'
}
