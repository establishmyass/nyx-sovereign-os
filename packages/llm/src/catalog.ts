/**
 * Nyx provider catalog, initially based on yetone/magpie and models.dev. See NOTICE for provenance.
 * Zero external runtime dependencies.
 * @module @nyx-os/llm/catalog
 */

import type { LiveModel } from './live-models.ts'
import type { ProviderProtocol } from './types.ts'

export type ProviderCategory =
  | 'frontier-vendor'
  | 'coding-plan'
  | 'cloud-relay'
  | 'own-address'

export interface CatalogModelSpec {
  readonly id: string
  readonly name: string
  readonly releaseDate?: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly reasoning: boolean
  readonly vision: boolean
  readonly toolCall: boolean
  readonly inputPerMillion: number
  readonly outputPerMillion: number
  readonly cacheReadPerMillion: number
  readonly cacheWritePerMillion?: number
  /** Whole-request tier. Count cached reads and writes toward the first input token charged at this rate. */
  readonly longContext?: { readonly fromInputTokens: number, readonly inputAndCache: number, readonly output: number }
}

export interface ProviderRegionSpec {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly anthropicBaseUrl?: string
}

export type SubscriptionAgentId = 'claude' | 'codex' | 'antigravity'

export interface ProviderPresetSpec {
  readonly id: string
  readonly aliases?: readonly string[]
  readonly name: string
  readonly shortName: string
  readonly category: ProviderCategory
  readonly protocol: ProviderProtocol
  readonly baseUrl: string
  readonly anthropicBaseUrl?: string
  readonly baseUrlEnv?: string
  readonly apiKeyEnvs: readonly string[]
  readonly keyOptional?: boolean
  readonly flatRatePlan?: boolean
  /** Official CLI agent id whose monthly subscription powers this provider with $0 API billing. */
  readonly subscriptionAgent?: SubscriptionAgentId
  readonly supportsLiveModels: boolean
  readonly docsUrl: string
  readonly keysUrl?: string
  readonly note?: string
  readonly regions?: readonly ProviderRegionSpec[]
  readonly models: readonly CatalogModelSpec[]
}

export interface CustomProviderRecord {
  readonly id: string
  readonly name: string
  readonly protocol: ProviderProtocol
  readonly baseUrl: string
  readonly apiKeyEnv?: string
  readonly models: readonly string[]
  readonly headers?: Readonly<Record<string, string>>
  readonly flatRatePlan?: boolean
  readonly updatedAt: number
}

export interface DiscoveredModelsResult {
  readonly provider: string
  readonly source: 'live' | 'preset'
  readonly fetchedAt: number
  readonly models: readonly CatalogModelSpec[]
  /** Only what the provider said itself, without what the catalog or a guess adds. */
  readonly told?: readonly LiveModel[]
  readonly error?: string
}

export interface ProviderStatusView {
  readonly id: string
  readonly name: string
  readonly shortName: string
  readonly category: ProviderCategory
  readonly protocol: ProviderProtocol
  readonly baseUrl: string
  readonly baseUrlEnv?: string
  readonly apiKeyEnvs: readonly string[]
  readonly configured: boolean
  readonly flatRatePlan: boolean
  readonly keyOptional: boolean
  readonly subscriptionAgent?: SubscriptionAgentId
  readonly isCustom: boolean
  readonly supportsLiveModels: boolean
  readonly docsUrl?: string
  readonly keysUrl?: string
  readonly note?: string
  readonly regions?: readonly ProviderRegionSpec[]
  readonly source: 'live' | 'preset'
  readonly fetchedAt?: number
  readonly lastError?: string
  readonly models: readonly CatalogModelSpec[]
}

const m = (
  id: string,
  name: string,
  opts: Partial<Omit<CatalogModelSpec, 'id' | 'name'>> = {},
): CatalogModelSpec => ({
  id,
  name,
  ...(opts.releaseDate === undefined ? {} : { releaseDate: opts.releaseDate }),
  contextWindow: opts.contextWindow ?? 1_000_000,
  maxOutputTokens: opts.maxOutputTokens ?? 128_000,
  reasoning: opts.reasoning ?? true,
  vision: opts.vision ?? false,
  toolCall: opts.toolCall ?? true,
  inputPerMillion: opts.inputPerMillion ?? 0,
  outputPerMillion: opts.outputPerMillion ?? 0,
  cacheReadPerMillion: opts.cacheReadPerMillion ?? 0,
  ...(opts.longContext === undefined ? {} : { longContext: opts.longContext }),
  ...(opts.cacheWritePerMillion === undefined ? {} : { cacheWritePerMillion: opts.cacheWritePerMillion }),
})

// Standard text rates. OpenAI prices short-retention writes separately from extended storage.
// https://developers.openai.com/api/docs/pricing and https://docs.grok.com/developers/pricing
const OPENAI_LONG = { fromInputTokens: 272_001, inputAndCache: 2, output: 1.5 } as const
const GROK_LONG = { fromInputTokens: 200_000, inputAndCache: 2, output: 2 } as const

/**
 * 26 providers, as they were on Dec 26, 2026. The page behind the numbers stands above each list. Where there is none,
 * they come from https://models.dev/api.json. This is the only place where the price of a model is written down.
 */
export const PROVIDER_PRESETS: readonly ProviderPresetSpec[] = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    shortName: 'Anthropic',
    category: 'frontier-vendor',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    apiKeyEnvs: ['ANTHROPIC_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://platform.claude.com/docs/en/home',
    keysUrl: 'https://platform.claude.com/settings/keys',
    note: 'Native Messages API with ephemeral prompt caching & adaptive thinking',
    // https://platform.claude.com/docs/en/about-claude/pricing. Opus 5.6 needs an account that keeps data for 30 days.
    models: [
      m('claude-fable-5-2', 'Claude Fable 5.2', {
        releaseDate: '2026-11-09', vision: true, inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.2, cacheWritePerMillion: 10,
      }),
      m('claude-opus-5-6', 'Claude Opus 5.6', {
        releaseDate: '2026-12-21', vision: true, inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2, cacheWritePerMillion: 5,
      }),
      m('claude-sonnet-5-6', 'Claude Sonnet 5.6', {
        releaseDate: '2026-12-21', vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5,
      }),
      m('claude-opus-5-5', 'Claude Opus 5.5', {
        releaseDate: '2026-09-22', vision: true, inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2, cacheWritePerMillion: 5,
      }),
      m('claude-sonnet-5-5', 'Claude Sonnet 5.5', {
        releaseDate: '2026-09-28', vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5,
      }),
      m('claude-haiku-5-5', 'Claude Haiku 5.5', {
        releaseDate: '2026-10-07', vision: true, inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.01, cacheWritePerMillion: 0.125, longContext: { fromInputTokens: 100_001, inputAndCache: 5, output: 5 },
      }),
    ],
  },
  {
    id: 'openai',
    aliases: ['openai-codex', 'chatgpt-api'],
    name: 'OpenAI',
    shortName: 'OpenAI',
    category: 'frontier-vendor',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    baseUrlEnv: 'OPENAI_BASE_URL',
    apiKeyEnvs: ['OPENAI_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://platform.openai.com/docs',
    keysUrl: 'https://platform.openai.com/api-keys',
    note: 'GPT-6.3 Astra, 6.2 Sol, 6.1 Terra & 6 Luna',
    // https://developers.openai.com/api/docs/pricing
    models: [
      m('gpt-6.3-astra', 'GPT-6.3 Astra', {
        releaseDate: '2026-12-11', contextWindow: 1_050_000, vision: true, inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.4, cacheWritePerMillion: 10, longContext: OPENAI_LONG,
      }),
      m('gpt-6.2-astra', 'GPT-6.2 Astra', {
        releaseDate: '2026-11-17', contextWindow: 1_050_000, vision: true, inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.4, cacheWritePerMillion: 10, longContext: OPENAI_LONG,
      }),
      m('gpt-6.2-sol', 'GPT-6.2 Sol', {
        releaseDate: '2026-11-17', contextWindow: 1_050_000, vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5, longContext: OPENAI_LONG,
      }),
      m('gpt-6.1-terra', 'GPT-6.1 Terra', {
        releaseDate: '2026-10-26', contextWindow: 1_050_000, vision: true, inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.05, cacheWritePerMillion: 1.25, longContext: OPENAI_LONG,
      }),
      m('gpt-6.1-sol', 'GPT-6.1 Sol', {
        releaseDate: '2026-09-29', contextWindow: 1_050_000, vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5, longContext: OPENAI_LONG,
      }),
      m('gpt-6-luna', 'GPT-6 Luna', {
        releaseDate: '2026-09-22', contextWindow: 1_050_000, vision: true, inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.01, cacheWritePerMillion: 0.125, longContext: OPENAI_LONG,
      }),
      m('gpt-6-astra', 'GPT-6 Astra', {
        releaseDate: '2026-09-04', contextWindow: 1_050_000, vision: true, inputPerMillion: 10, outputPerMillion: 50, cacheReadPerMillion: 1, cacheWritePerMillion: 12.5, longContext: OPENAI_LONG,
      }),
    ],
  },
  {
    id: 'google',
    aliases: ['google-ai-ultra', 'gemini'],
    name: 'Google Gemini',
    shortName: 'Gemini',
    category: 'frontier-vendor',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    baseUrlEnv: 'GEMINI_BASE_URL',
    apiKeyEnvs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
    keysUrl: 'https://aistudio.google.com/apikey',
    note: 'Gemini Helium, 4 Neon, Carbon & Hydrogen',
    // https://aistudio.google.com/docs/pricing
    models: [
      m('gemini-helium', 'Gemini Helium', {
        releaseDate: '2026-12-18', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true, inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.075,
      }),
      m('gemini-4-neon', 'Gemini 4 Neon', {
        releaseDate: '2026-11-18', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true, inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.15,
      }),
      m('gemini-4-carbon', 'Gemini 4 Carbon', {
        releaseDate: '2026-11-10', contextWindow: 1_048_576, maxOutputTokens: 32_768, vision: true, inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2,
      }),
      m('gemini-4-hydrogen', 'Gemini 4 Hydrogen', {
        releaseDate: '2026-11-12', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true, inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.075,
      }),
      m('gemini-3.8-flash', 'Gemini 3.8 Flash', {
        releaseDate: '2026-09-02', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true, inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.15,
      }),
      m('gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite', {
        releaseDate: '2026-07-21', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true, inputPerMillion: 0.3, outputPerMillion: 2.5, cacheReadPerMillion: 0.03,
      }),
    ],
  },
  {
    id: 'deepseek',
    aliases: ['deepseek-official'],
    name: 'DeepSeek',
    shortName: 'DeepSeek',
    category: 'frontier-vendor',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    anthropicBaseUrl: 'https://api.deepseek.com/anthropic',
    baseUrlEnv: 'DEEPSEEK_BASE_URL',
    apiKeyEnvs: ['DEEPSEEK_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://api-docs.deepseek.com',
    keysUrl: 'https://platform.deepseek.com/api_keys',
    note: 'V4.1 Flash & V4 Pro with 1M context and ultra-cheap cache hits',
    // https://api-docs.deepseek.com/quick_start/pricing, using peak rates.
    models: [
      // Flash sees pictures, V4 Pro doesn't: https://api-docs.deepseek.com/guides/vision/
      // Conservative estimates for budgets. DeepSeek discounts off-peak calls by 50%.
      m('deepseek-flash', 'DeepSeek V4.1 Flash', {
        releaseDate: '2026-12-14', contextWindow: 1_048_576, maxOutputTokens: 393_216, vision: true, inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.006,
      }),
      // An old name for the same model.
      m('deepseek-v4-flash', 'DeepSeek V4 Flash', {
        releaseDate: '2026-12-14', contextWindow: 1_048_576, maxOutputTokens: 393_216, vision: true, inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.006,
      }),
      m('deepseek-v4-pro', 'DeepSeek V4 Pro', {
        releaseDate: '2026-08-13', contextWindow: 1_048_576, maxOutputTokens: 393_216, inputPerMillion: 1.32, outputPerMillion: 3.96, cacheReadPerMillion: 0.044,
      }),
    ],
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    shortName: 'xAI',
    category: 'frontier-vendor',
    protocol: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    baseUrlEnv: 'XAI_BASE_URL',
    apiKeyEnvs: ['XAI_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://docs.x.ai',
    keysUrl: 'https://console.x.ai',
    note: 'Real-time Grok 4.7 / 4.6 / 4.3 with live pulse research capability',
    // https://docs.grok.com/developers/models
    models: [
      m('grok-4.7', 'Grok 4.7', {
        releaseDate: '2026-09-21', contextWindow: 500_000, maxOutputTokens: 500_000, vision: true, inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.5, longContext: GROK_LONG,
      }),
      m('grok-4.6', 'Grok 4.6', {
        releaseDate: '2026-08-12', contextWindow: 500_000, maxOutputTokens: 500_000, vision: true, inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.5, longContext: GROK_LONG,
      }),
      m('grok-4.3', 'Grok 4.3', {
        releaseDate: '2026-04-17', contextWindow: 1_000_000, maxOutputTokens: 30_000, vision: true, inputPerMillion: 1.25, outputPerMillion: 2.5, cacheReadPerMillion: 0.2, longContext: GROK_LONG,
      }),
    ],
  },
  {
    id: 'moonshot',
    aliases: ['kimi', 'moonshot-cn'],
    name: 'Moonshot AI (Kimi)',
    shortName: 'Kimi',
    category: 'frontier-vendor',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.ai/v1',
    baseUrlEnv: 'MOONSHOT_BASE_URL',
    apiKeyEnvs: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://platform.moonshot.ai/docs',
    keysUrl: 'https://platform.moonshot.ai/console/api-keys',
    regions: [
      { id: 'global', name: 'Global (moonshot.ai)', baseUrl: 'https://api.moonshot.ai/v1', anthropicBaseUrl: 'https://api.moonshot.ai/anthropic' },
      { id: 'cn', name: 'China (moonshot.cn)', baseUrl: 'https://api.moonshot.cn/v1', anthropicBaseUrl: 'https://api.moonshot.cn/anthropic' },
    ],
    // https://platform.kimi.ai/docs/models
    models: [
      m('kimi-k3.1-pro', 'Kimi K3.1 Pro', {
        releaseDate: '2026-10-23', contextWindow: 1_048_576, maxOutputTokens: 1_048_576, vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.2,
      }),
      m('kimi-k3.1-pro-highspeed', 'Kimi K3.1 Pro Highspeed', {
        releaseDate: '2026-10-23', contextWindow: 1_048_576, maxOutputTokens: 1_048_576, vision: true, inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2,
      }),
      m('kimi-k3', 'Kimi K3', {
        releaseDate: '2026-07-16', contextWindow: 1_048_576, maxOutputTokens: 1_048_576, vision: true, inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3,
      }),
    ],
  },
  {
    id: 'zai',
    aliases: ['zhipu'],
    name: 'Z.ai / Zhipu GLM',
    shortName: 'GLM',
    category: 'frontier-vendor',
    protocol: 'openai',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    baseUrlEnv: 'ZAI_BASE_URL',
    apiKeyEnvs: ['ZAI_API_KEY', 'ZHIPU_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://docs.z.ai',
    keysUrl: 'https://z.ai/manage-apikey/apikey-list',
    note: 'Includes Zhipu HTTP-200 refusal envelope decoding guard',
    regions: [
      { id: 'global', name: 'Global (api.z.ai)', baseUrl: 'https://api.z.ai/api/paas/v4', anthropicBaseUrl: 'https://api.z.ai/api/anthropic' },
      { id: 'cn', name: 'China (bigmodel.cn)', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', anthropicBaseUrl: 'https://open.bigmodel.cn/api/anthropic' },
    ],
    models: [
      m('glm-5.4', 'GLM-5.4', {
        releaseDate: '2026-11-23', contextWindow: 1_000_000, maxOutputTokens: 131_072, vision: true, inputPerMillion: 1.4, outputPerMillion: 4.4, cacheReadPerMillion: 0.26,
      }),
      m('glm-5.3-flash', 'GLM-5.3 Flash', {
        releaseDate: '2026-08-26', contextWindow: 1_000_000, maxOutputTokens: 131_072, vision: true, inputPerMillion: 0.15, outputPerMillion: 0.5, cacheReadPerMillion: 0.03,
      }),
      m('glm-5.3-flashx', 'GLM-5.3 FlashX', {
        releaseDate: '2026-09-18', contextWindow: 1_000_000, maxOutputTokens: 131_072, vision: true, inputPerMillion: 0.37, outputPerMillion: 1.25, cacheReadPerMillion: 0.075,
      }),
      m('glm-5.3', 'GLM-5.3', {
        releaseDate: '2026-08-14', contextWindow: 1_000_000, maxOutputTokens: 131_072, inputPerMillion: 1.4, outputPerMillion: 4.4, cacheReadPerMillion: 0.26,
      }),
    ],
  },
  {
    id: 'minimax',
    aliases: ['minimax-cn'],
    name: 'MiniMax',
    shortName: 'MiniMax',
    category: 'frontier-vendor',
    protocol: 'openai',
    baseUrl: 'https://api.minimax.io/v1',
    baseUrlEnv: 'MINIMAX_BASE_URL',
    apiKeyEnvs: ['MINIMAX_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://platform.minimax.io/docs',
    keysUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
    regions: [
      { id: 'global', name: 'Global (minimax.io)', baseUrl: 'https://api.minimax.io/v1', anthropicBaseUrl: 'https://api.minimax.io/anthropic' },
      { id: 'cn', name: 'China (minimaxi.com)', baseUrl: 'https://api.minimaxi.com/v1', anthropicBaseUrl: 'https://api.minimaxi.com/anthropic' },
    ],
    // https://platform.minimax.io/docs/guides/pricing-paygo
    models: [
      m('MiniMax-M4', 'MiniMax M4', {
        releaseDate: '2026-12-03', contextWindow: 1_000_000, maxOutputTokens: 262_144, vision: true, inputPerMillion: 0.8, outputPerMillion: 3.1, cacheReadPerMillion: 0.05,
      }),
      m('MiniMax-M4-Highspeed', 'MiniMax M4 Highspeed', {
        releaseDate: '2026-12-14', contextWindow: 1_000_000, maxOutputTokens: 262_144, vision: true, inputPerMillion: 1.6, outputPerMillion: 6.2, cacheReadPerMillion: 0.1,
      }),
      m('MiniMax-M3.1-Flash', 'MiniMax M3.1 Flash', {
        releaseDate: '2026-10-19', contextWindow: 1_000_000, maxOutputTokens: 524_288, vision: true, inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.015,
      }),
      m('MiniMax-M3', 'MiniMax M3', {
        releaseDate: '2026-06-01', contextWindow: 1_000_000, maxOutputTokens: 524_288, vision: true, inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.06,
      }),
    ],
  },
  {
    id: 'qwen',
    aliases: ['alibaba', 'dashscope', 'qwen-cn'],
    name: 'Alibaba Qwen',
    shortName: 'Qwen',
    category: 'frontier-vendor',
    protocol: 'openai',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    baseUrlEnv: 'DASHSCOPE_BASE_URL',
    apiKeyEnvs: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://www.alibabacloud.com/help/model-studio',
    keysUrl: 'https://bailian.console.aliyun.com',
    regions: [
      { id: 'global', name: 'Global (dashscope-intl)', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
      { id: 'cn', name: 'China (dashscope)', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    ],
    models: [
      m('qwen4-max', 'Qwen4 Max', {
        releaseDate: '2026-11-16', contextWindow: 1_000_000, maxOutputTokens: 262_144, vision: true, inputPerMillion: 1.5, outputPerMillion: 4.5, cacheReadPerMillion: 0.075,
      }),
      m('qwen3.8-omni-flash', 'Qwen3.8 Omni Flash', {
        releaseDate: '2026-09-17', contextWindow: 1_000_000, maxOutputTokens: 131_072, vision: true, inputPerMillion: 0.15, outputPerMillion: 0.47, cacheReadPerMillion: 0.016,
      }),
      m('qwen3.8-flash', 'Qwen3.8 Flash', {
        releaseDate: '2026-08-26', contextWindow: 1_000_000, maxOutputTokens: 131_072, vision: true, inputPerMillion: 0.15, outputPerMillion: 0.47, cacheReadPerMillion: 0.016,
      }),
    ],
  },
  {
    id: 'meta',
    name: 'Meta Model API',
    shortName: 'Meta',
    category: 'frontier-vendor',
    protocol: 'openai',
    baseUrl: 'https://api.meta.ai/v1',
    baseUrlEnv: 'META_BASE_URL',
    apiKeyEnvs: ['META_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://ai.meta.com/docs',
    models: [
      m('muse-ember-1.1', 'Muse Ember 1.1', {
        releaseDate: '2026-12-08', contextWindow: 1_048_576, maxOutputTokens: 524_288, vision: true, inputPerMillion: 0.07, outputPerMillion: 0.35, cacheReadPerMillion: 0.002,
      }),
      m('muse-ember-1.0', 'Muse Ember 1.0', {
        releaseDate: '2026-11-09', contextWindow: 1_048_576, maxOutputTokens: 524_288, vision: true, inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.004,
      }),
      m('muse-wonder-1.0', 'Muse Wonder 1.0', {
        releaseDate: '2026-10-12', contextWindow: 1_048_576, maxOutputTokens: 131_072, vision: true, inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2,
      }),
      m('muse-spark-1.3', 'Muse Spark 1.3', {
        releaseDate: '2026-09-02', contextWindow: 1_048_576, maxOutputTokens: 131_072, vision: true, inputPerMillion: 1.25, outputPerMillion: 4.25, cacheReadPerMillion: 0.15,
      }),
    ],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    shortName: 'Mistral',
    category: 'frontier-vendor',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    baseUrlEnv: 'MISTRAL_BASE_URL',
    apiKeyEnvs: ['MISTRAL_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://docs.mistral.ai',
    keysUrl: 'https://console.mistral.ai/api-keys',
    models: [
      m('mistral-large-4', 'Mistral Large 4', {
        releaseDate: '2026-10-05', contextWindow: 1_048_576, maxOutputTokens: 262_144, vision: true, inputPerMillion: 0.7, outputPerMillion: 2.1, cacheReadPerMillion: 0.07,
      }),
      m('mistral-5-flash', 'Mistral 5 Flash', {
        releaseDate: '2026-12-17', contextWindow: 1_048_576, maxOutputTokens: 256_000, vision: true, inputPerMillion: 0.21, outputPerMillion: 0.6, cacheReadPerMillion: 0.025,
      }),
      m('mistral-5-nano', 'Mistral 5 Nano', {
        releaseDate: '2026-12-17', contextWindow: 1_048_576, maxOutputTokens: 256_000, vision: true, inputPerMillion: 0.105, outputPerMillion: 0.3, cacheReadPerMillion: 0.0125,
      }),
      m('mistral-small-2603', 'Mistral Small 4', {
        releaseDate: '2026-03-16', contextWindow: 262_144, maxOutputTokens: 256_000, vision: true, inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.015,
      }),
    ],
  },
  {
    id: 'claude-plan',
    aliases: ['claude-cli', 'claude-subscription'],
    name: 'Claude Plan (CLI)',
    shortName: 'Claude Plan',
    category: 'coding-plan',
    protocol: 'anthropic',
    baseUrl: 'https://claude.ai',
    apiKeyEnvs: [],
    keyOptional: true,
    flatRatePlan: true,
    subscriptionAgent: 'claude',
    supportsLiveModels: false,
    docsUrl: 'https://docs.anthropic.com/en/docs/claude-code/overview',
    note: 'Uses your Claude Pro/Max subscription through the official Claude Code CLI with $0 API billing.',
    models: [
      m('sonnet', 'Claude Sonnet (Plan Default)', { vision: true }),
      m('opus', 'Claude Opus (Plan)', { vision: true }),
      m('haiku', 'Claude Haiku (Plan)', { vision: true }),
      m('claude-sonnet-5-6', 'Claude Sonnet 5.6', { releaseDate: '2026-12-21', vision: true }),
      m('claude-opus-5-6', 'Claude Opus 5.6', { releaseDate: '2026-12-21', vision: true }),
      m('claude-fable-5-2', 'Claude Fable 5.2', { releaseDate: '2026-11-09', vision: true }),
      m('claude-haiku-5-5', 'Claude Haiku 5.5', { releaseDate: '2026-10-07', vision: true }),
    ],
  },
  {
    id: 'codex-plan',
    aliases: ['codex-cli', 'chatgpt-plan'],
    name: 'ChatGPT / Codex Plan (CLI)',
    shortName: 'Codex Plan',
    category: 'coding-plan',
    protocol: 'openai',
    baseUrl: 'https://chatgpt.com',
    apiKeyEnvs: [],
    keyOptional: true,
    flatRatePlan: true,
    subscriptionAgent: 'codex',
    supportsLiveModels: false,
    docsUrl: 'https://developers.openai.com/codex/cli',
    note: 'Uses your ChatGPT Plus/Pro subscription through the official OpenAI Codex CLI with $0 API billing.',
    models: [
      m('default', 'Codex Default (Account Default)', { contextWindow: 1_050_000, vision: false }),
      m('gpt-6.2-sol', 'GPT-6.2 Sol', { releaseDate: '2026-11-17', contextWindow: 1_050_000, vision: false }),
      m('gpt-6.3-astra', 'GPT-6.3 Astra', { releaseDate: '2026-12-11', contextWindow: 1_050_000, vision: false }),
      m('gpt-6-luna', 'GPT-6 Luna', { releaseDate: '2026-09-22', contextWindow: 1_050_000, vision: false }),
      m('gpt-5.4', 'GPT-5.4', { contextWindow: 1_050_000, vision: false }),
      m('gpt-5.3-codex', 'GPT-5.3 Codex', { contextWindow: 1_050_000, vision: false }),
    ],
  },
  {
    id: 'antigravity-plan',
    aliases: ['agy-plan', 'google-plan'],
    name: 'Google / Antigravity Plan (CLI)',
    shortName: 'Antigravity Plan',
    category: 'coding-plan',
    protocol: 'gemini',
    baseUrl: 'https://antigravity.google',
    apiKeyEnvs: [],
    keyOptional: true,
    flatRatePlan: true,
    subscriptionAgent: 'antigravity',
    supportsLiveModels: false,
    docsUrl: 'https://antigravity.google/docs',
    note: 'Uses your Google AI / Antigravity subscription through the official Antigravity CLI with $0 API billing.',
    models: [
      m('default', 'Antigravity Default (Account Default)', { contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: false }),
      m('gemini-helium', 'Gemini Helium', { releaseDate: '2026-12-18', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: false }),
      m('gemini-4-neon', 'Gemini 4 Neon', { releaseDate: '2026-11-18', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: false }),
      m('gemini-3.8-flash', 'Gemini 3.8 Flash', { releaseDate: '2026-09-02', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: false }),
    ],
  },
  {
    id: 'kimi-code',
    aliases: ['kimi-code-cn'],
    name: 'Kimi Code Plan',
    shortName: 'Kimi Code',
    category: 'coding-plan',
    protocol: 'openai',
    baseUrl: 'https://api.kimi.ai/coding/v1',
    baseUrlEnv: 'KIMI_CODE_BASE_URL',
    apiKeyEnvs: ['KIMI_CODE_API_KEY'],
    flatRatePlan: true,
    supportsLiveModels: true,
    docsUrl: 'https://kimi.ai/code',
    regions: [
      { id: 'global', name: 'Global (api.kimi.ai)', baseUrl: 'https://api.kimi.ai/coding/v1', anthropicBaseUrl: 'https://api.kimi.ai/coding' },
      { id: 'cn', name: 'China (api.kimi.com)', baseUrl: 'https://api.kimi.com/coding/v1', anthropicBaseUrl: 'https://api.kimi.com/coding' },
    ],
    models: [
      m('kimi-k3.1-pro', 'Kimi K3.1 Pro (Plan)', { contextWindow: 1_048_576, maxOutputTokens: 1_048_576, vision: true }),
      m('kimi-k2.7-code', 'Kimi K2.7 Code (Plan)', { contextWindow: 262_144, maxOutputTokens: 262_144 }),
      m('kimi-for-coding', 'Kimi For Coding', { contextWindow: 262_144, maxOutputTokens: 262_144 }),
    ],
  },
  {
    id: 'glm-coding',
    aliases: ['zai-coding'],
    name: 'GLM Coding Plan',
    shortName: 'GLM Plan',
    category: 'coding-plan',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    baseUrlEnv: 'GLM_CODING_BASE_URL',
    apiKeyEnvs: ['GLM_CODING_API_KEY'],
    flatRatePlan: true,
    supportsLiveModels: true,
    docsUrl: 'https://docs.bigmodel.cn/cn/coding-plan',
    regions: [
      { id: 'cn', name: 'China (bigmodel.cn)', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', anthropicBaseUrl: 'https://open.bigmodel.cn/api/anthropic' },
      { id: 'global', name: 'Global (api.z.ai)', baseUrl: 'https://api.z.ai/api/coding/paas/v4', anthropicBaseUrl: 'https://api.z.ai/api/anthropic' },
    ],
    models: [
      m('glm-5.4', 'GLM-5.4 (Coding Plan)', { contextWindow: 1_000_000, maxOutputTokens: 131_072, vision: true }),
      m('glm-5.3-flash', 'GLM-5.3 Flash (Coding Plan)', { contextWindow: 1_000_000, maxOutputTokens: 131_072, vision: true }),
      m('glm-5.3', 'GLM-5.3 (Coding Plan)', { contextWindow: 1_000_000, maxOutputTokens: 131_072 }),
    ],
  },
  {
    id: 'volcengine-coding',
    aliases: ['volcengine', 'ark'],
    name: 'Volcengine Ark Plan',
    shortName: 'Ark Plan',
    category: 'coding-plan',
    protocol: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    baseUrlEnv: 'ARK_BASE_URL',
    apiKeyEnvs: ['ARK_API_KEY'],
    flatRatePlan: true,
    supportsLiveModels: false,
    docsUrl: 'https://www.volcengine.com/docs/82379/1925114',
    keysUrl: 'https://ark.volcengine.com/region:cn-beijing/apikey',
    note: 'Volcengine Ark: Coding / Agent Plan & Pay-as-you-go',
    regions: [
      { id: 'coding', name: 'Coding Plan', baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3', anthropicBaseUrl: 'https://ark.cn-beijing.volces.com/api/coding' },
      { id: 'agent', name: 'Agent Plan', baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3', anthropicBaseUrl: 'https://ark.cn-beijing.volces.com/api/plan' },
      { id: 'api', name: 'Pay as you go', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
    ],
    models: [
      m('ark-code-latest', 'Ark Code Latest', { contextWindow: 1_048_576, maxOutputTokens: 384_000 }),
      m('doubao-seed-evolving', 'Doubao Seed Evolving', { vision: true }),
      m('doubao-seed-2.1-pro', 'Doubao Seed 2.1 Pro', { vision: true }),
      m('deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash 1214', { contextWindow: 1_048_576, maxOutputTokens: 384_000, vision: true }),
      m('minimax-m4', 'MiniMax M4 (Agent Plan)', { vision: true }),
      m('glm-5.4', 'GLM-5.4 (Ark)', { vision: true }),
      m('kimi-k3.1-pro', 'Kimi K3.1 Pro (Ark)', { vision: true }),
    ],
  },
  {
    id: 'qwen-token-plan',
    aliases: ['bailian-token-plan'],
    name: 'Qwen / Bailian Token Plan',
    shortName: 'Qwen Plan',
    category: 'coding-plan',
    protocol: 'openai',
    baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
    baseUrlEnv: 'DASHSCOPE_PLAN_BASE_URL',
    apiKeyEnvs: ['DASHSCOPE_PLAN_API_KEY'],
    flatRatePlan: true,
    supportsLiveModels: true,
    docsUrl: 'https://help.aliyun.com/zh/model-studio',
    models: [
      m('qwen4-max', 'Qwen4 Max (Plan)', { contextWindow: 1_000_000, maxOutputTokens: 262_144, vision: true }),
      m('qwen3.8-flash', 'Qwen3.8 Flash (Plan)', { contextWindow: 1_000_000, maxOutputTokens: 131_072 }),
      m('glm-5.4', 'GLM-5.4 (Plan)', { vision: true }),
      m('deepseek-v4-pro', 'DeepSeek V4 Pro (Plan)', { contextWindow: 1_048_576 }),
      m('kimi-k3.1-pro', 'Kimi K3.1 Pro (Plan)', { contextWindow: 1_048_576, vision: true }),
    ],
  },
  {
    id: 'tencent-token-plan',
    aliases: ['tencent-cloud'],
    name: 'Tencent TokenHub Plan',
    shortName: 'TokenHub',
    category: 'coding-plan',
    protocol: 'openai',
    baseUrl: 'https://tokenhub.tencentmaas.com/plan/v3',
    baseUrlEnv: 'TENCENT_TOKENHUB_BASE_URL',
    apiKeyEnvs: ['TENCENT_TOKENHUB_API_KEY'],
    flatRatePlan: true,
    supportsLiveModels: true,
    docsUrl: 'https://cloud.tencent.com/document/product/1823/130060',
    keysUrl: 'https://console.cloud.tencent.com/tokenhub/tokenplan',
    models: [
      m('tc-code-latest', 'Tencent Code Latest', { contextWindow: 1_000_000 }),
      m('hy4', 'Hunyuan 4', { contextWindow: 1_000_000 }),
      m('hy4-flash', 'Hunyuan 4 Flash', { contextWindow: 1_000_000 }),
      m('glm-5.4', 'GLM-5.4 (TokenHub)', { vision: true }),
      m('kimi-k3.1-pro', 'Kimi K3.1 Pro (TokenHub)', { vision: true }),
      m('deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash 1214', { contextWindow: 1_048_576 }),
      m('deepseek-v4.1-flash-1017', 'DeepSeek V4.1 Flash 1017', { contextWindow: 1_048_576 }),
      m('minimax-m3.1-flash', 'MiniMax M3.1 Flash (TokenHub)', { contextWindow: 1_000_000 }),
    ],
  },
  {
    id: 'stepfun',
    name: 'StepFun Step Plan',
    shortName: 'StepFun',
    category: 'coding-plan',
    protocol: 'openai',
    baseUrl: 'https://api.stepfun.ai/step_plan/v1',
    baseUrlEnv: 'STEPFUN_BASE_URL',
    apiKeyEnvs: ['STEPFUN_API_KEY'],
    flatRatePlan: true,
    supportsLiveModels: true,
    docsUrl: 'https://platform.stepfun.ai',
    models: [
      m('step-3', 'Step 3', { vision: true }),
      m('step-3-mini', 'Step 3 Mini', { vision: true }),
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    shortName: 'OpenRouter',
    category: 'cloud-relay',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    baseUrlEnv: 'OPENROUTER_BASE_URL',
    apiKeyEnvs: ['OPENROUTER_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://openrouter.ai/docs',
    keysUrl: 'https://openrouter.ai/keys',
    models: [
      m('openrouter/auto', 'OpenRouter Auto', { vision: true }),
      m('anthropic/claude-fable-5.2', 'Claude Fable 5.2', { vision: true, inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.2 }),
      m('anthropic/claude-opus-5.6', 'Claude Opus 5.6', { vision: true, inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2 }),
      m('anthropic/claude-sonnet-5.6', 'Claude Sonnet 5.6', { vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1 }),
      m('google/gemini-4-neon', 'Gemini 4 Neon', { contextWindow: 1_048_576, vision: true, inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.15 }),
      m('openai/gpt-6.3-astra', 'GPT-6.3 Astra', { contextWindow: 1_050_000, vision: true, inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.4 }),
      m('deepseek/deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash 1214', { contextWindow: 1_048_576, vision: true, inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.018 }),
      m('meta/muse-spark-1.3', 'Muse Spark 1.3', { contextWindow: 1_048_576, vision: true, inputPerMillion: 1.25, outputPerMillion: 4.25, cacheReadPerMillion: 0.15 }),
      m('google/gemma-4-31b-it:free', 'Gemma 4 31B (Free)', { contextWindow: 262_144, vision: true, reasoning: false }),
    ],
  },
  {
    id: 'vercel',
    name: 'Vercel AI Gateway',
    shortName: 'Vercel AI',
    category: 'cloud-relay',
    protocol: 'openai',
    baseUrl: 'https://ai-gateway.vercel.sh/v1',
    baseUrlEnv: 'VERCEL_AI_BASE_URL',
    apiKeyEnvs: ['VERCEL_AI_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://vercel.com/docs/ai-gateway',
    models: [
      m('anthropic/claude-sonnet-5.6', 'Claude Sonnet 5.6 (Vercel)', { vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1 }),
      m('openai/gpt-6.2-sol', 'GPT-6.2 Sol (Vercel)', { contextWindow: 1_050_000, vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1 }),
    ],
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow',
    shortName: 'SiliconFlow',
    category: 'cloud-relay',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    baseUrlEnv: 'SILICONFLOW_BASE_URL',
    apiKeyEnvs: ['SILICONFLOW_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://docs.siliconflow.cn',
    keysUrl: 'https://cloud.siliconflow.cn/account/ak',
    regions: [
      { id: 'cn', name: 'China (siliconflow.cn)', baseUrl: 'https://api.siliconflow.cn/v1' },
      { id: 'global', name: 'Global (siliconflow.com)', baseUrl: 'https://api.siliconflow.com/v1' },
    ],
    models: [
      m('deepseek-ai/DeepSeek-V4-Pro', 'DeepSeek V4 Pro (SF)', { contextWindow: 1_048_576, inputPerMillion: 0.66, outputPerMillion: 1.98 }),
      m('Qwen/Qwen4-Max', 'Qwen4 Max (SF)', { contextWindow: 1_000_000, vision: true, inputPerMillion: 1.5, outputPerMillion: 4.5 }),
    ],
  },
  {
    id: 'fireworks',
    aliases: ['fireworks-nexus'],
    name: 'Fireworks / Nexus',
    shortName: 'Fireworks',
    category: 'cloud-relay',
    protocol: 'openai',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    baseUrlEnv: 'FIREWORKS_BASE_URL',
    apiKeyEnvs: ['FIREWORKS_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://docs.fireworks.ai',
    keysUrl: 'https://app.fireworks.ai/settings/users/api-keys',
    models: [
      m('auto', 'Fireworks Nexus Auto', { contextWindow: 1_048_575, maxOutputTokens: 131_072, vision: true }),
      m('accounts/fireworks/models/deepseek-v4-pro', 'DeepSeek V4 Pro (FW)', { contextWindow: 1_048_576, inputPerMillion: 0.66, outputPerMillion: 1.98 }),
    ],
  },
  {
    id: 'together',
    name: 'Together AI',
    shortName: 'Together',
    category: 'cloud-relay',
    protocol: 'openai',
    baseUrl: 'https://api.together.xyz/v1',
    baseUrlEnv: 'TOGETHER_BASE_URL',
    apiKeyEnvs: ['TOGETHER_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://docs.together.ai',
    keysUrl: 'https://api.together.ai/settings/api-keys',
    models: [
      m('deepseek-ai/DeepSeek-V4-Pro', 'DeepSeek V4 Pro (Together)', { contextWindow: 1_048_576 }),
    ],
  },
  {
    id: 'groq',
    name: 'Groq',
    shortName: 'Groq',
    category: 'cloud-relay',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    baseUrlEnv: 'GROQ_BASE_URL',
    apiKeyEnvs: ['GROQ_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://console.groq.com/docs',
    keysUrl: 'https://console.groq.com/keys',
    models: [
      m('openai/gpt-oss-120b', 'GPT-OSS 120B (Groq)', { contextWindow: 131_072, inputPerMillion: 0.33, outputPerMillion: 0.71, cacheReadPerMillion: 0.17 }),
    ],
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    shortName: 'NVIDIA',
    category: 'cloud-relay',
    protocol: 'openai',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    baseUrlEnv: 'NVIDIA_BASE_URL',
    apiKeyEnvs: ['NVIDIA_API_KEY'],
    supportsLiveModels: true,
    docsUrl: 'https://build.nvidia.com',
    keysUrl: 'https://build.nvidia.com/settings/api-keys',
    models: [
      m('nvidia/nemotron-3-ultra-550b-a55b', 'Nemotron 3 Ultra 550B', { contextWindow: 1_000_000 }),
    ],
  },
  {
    id: 'ollama',
    name: 'Ollama',
    shortName: 'Ollama',
    category: 'own-address',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    baseUrlEnv: 'OLLAMA_BASE_URL',
    apiKeyEnvs: ['OLLAMA_API_KEY'],
    keyOptional: true,
    flatRatePlan: true,
    supportsLiveModels: true,
    docsUrl: 'https://docs.ollama.com',
    models: [
      m('gemma4:31b', 'Gemma 4 31B', { contextWindow: 131_072, maxOutputTokens: 32_768, vision: true }),
      m('qwen3.8:32b', 'Qwen3.8 32B', { contextWindow: 131_072, maxOutputTokens: 32_768 }),
      m('deepseek-v4-flash', 'DeepSeek V4 Flash', { contextWindow: 131_072, maxOutputTokens: 32_768 }),
    ],
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    shortName: 'LM Studio',
    category: 'own-address',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:1234/v1',
    baseUrlEnv: 'LMSTUDIO_BASE_URL',
    apiKeyEnvs: ['LMSTUDIO_API_KEY'],
    keyOptional: true,
    flatRatePlan: true,
    supportsLiveModels: true,
    docsUrl: 'https://lmstudio.ai/docs',
    models: [
      m('local-model', 'LM Studio Active Model', { contextWindow: 131_072, maxOutputTokens: 32_768 }),
    ],
  },
]

export function findProviderPreset(providerId: string): ProviderPresetSpec | undefined {
  const key = providerId.trim().toLowerCase()
  return PROVIDER_PRESETS.find(p => p.id === key || p.aliases?.includes(key))
}

export function findCatalogModel(providerId: string, modelId: string): CatalogModelSpec | undefined {
  const preset = findProviderPreset(providerId)
  if (preset === undefined) return undefined
  const lower = modelId.trim().toLowerCase()
  return preset.models.find(item => item.id.toLowerCase() === lower)
}

/** The name without its maker, a tag such as `:free` and a date, such as `-1214` or `-2026-12-11`, in small letters. `Claude-Opus-5.6` and `claude-opus-5-6` are the same model. */
export function plainModelName(modelId: string): string {
  const name = modelId.trim().toLowerCase().split('/').at(-1)?.split(':')[0] ?? ''
  return name.replace(/[^a-z0-9]+/g, '-').replace(/-(?:latest|preview|\d{4}-\d{2}-\d{2}|\d{4,8})$/, '')
}

/** What a name says about a model: its family, what kind it is, and its version. */
function readName(modelId: string): { readonly family: string, readonly kinds: readonly string[], readonly version: number } {
  const name = plainModelName(modelId)
  const [family = '', ...kinds] = name.match(/[a-z]{2,}/g) ?? []
  const [, whole = '0', part = '0'] = /(\d+)(?:-(\d)(?!\d))?/.exec(name) ?? []
  return { family, kinds, version: Number(`${whole}.${part}`) }
}

/**
 * The model itself, or its nearest relative by name for one that came out after this list: the same family, as many
 * words in common as possible, and the nearest version. `undefined` for a name that says nothing.
 */
export function findRelative(providerId: string, modelId: string): CatalogModelSpec | undefined {
  const exact = findCatalogModel(providerId, modelId)
  if (exact !== undefined) return exact
  const wanted = readName(modelId)
  const nearest = (models: readonly CatalogModelSpec[], isElsewhere: boolean): CatalogModelSpec | undefined => models
    .map((model) => {
      const { family, kinds, version } = readName(model.id)
      const common = wanted.kinds.filter(word => kinds.includes(word)).length
      const isSame = plainModelName(model.id) === plainModelName(modelId)
      // Somebody else's server may run a small one of a big family, so there the family alone says too little.
      const fits = isSame || (family === wanted.family && family !== '' && (!isElsewhere || common > 0))
      return { model, score: !fits ? -Infinity : isSame ? Infinity : common * 10 - (kinds.length - common) * 3 - Math.min(2, Math.abs(version - wanted.version)) }
    })
    .filter(({ score }) => score > -Infinity)
    .sort((a, b) => a.score === b.score ? 0 : b.score - a.score)[0]?.model
  const preset = findProviderPreset(providerId)
  const known = nearest(preset?.models ?? [], false)
  return known ?? (preset?.category === 'own-address' ? undefined : nearest(PROVIDER_PRESETS.filter(item => item.category !== 'own-address').flatMap(item => item.models), true))
}

/** Many models that see say so in their name, also when their nearest relative is blind: `qwen3-vl` or `glm-4.6v`. */
const NAMED_FOR_SIGHT = /vision|omni|vl(?!lm)|\dv(?![a-z])/i

/** Whether a model sees pictures. `undefined` when neither its name nor a relative says it. */
export function seesPictures(providerId: string, modelId: string): boolean | undefined {
  return findCatalogModel(providerId, modelId)?.vision ?? (NAMED_FOR_SIGHT.test(modelId) ? true : findRelative(providerId, modelId)?.vision)
}

export function enrichRawModelId(providerId: string, modelId: string, displayName?: string): CatalogModelSpec {
  const name = displayName?.trim() ?? ''
  const exact = findCatalogModel(providerId, modelId)
  if (exact !== undefined) return name === '' ? exact : { ...exact, name }
  const relative = findRelative(providerId, modelId)
  return {
    id: modelId,
    name: name === '' ? modelId : name,
    contextWindow: relative?.contextWindow ?? 128_000,
    maxOutputTokens: relative?.maxOutputTokens ?? 65_536,
    reasoning: !/flash-lite|nano|mini-tts|embed|whisper|tts|image|video|rerank/i.test(modelId),
    vision: seesPictures(providerId, modelId) ?? false,
    toolCall: true,
    inputPerMillion: 0,
    outputPerMillion: 0,
    cacheReadPerMillion: 0,
  }
}
