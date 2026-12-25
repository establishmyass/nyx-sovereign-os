/**
 * Dec-2026 Magpie-aligned provider preset & model catalog (`yetone/magpie` + `models.dev`).
 * Zero external runtime dependencies.
 * @module @nyx-os/llm/catalog
 */

import type { ProviderProtocol } from './types.ts'

export type ProviderCategory =
  | 'subscription-gateway'
  | 'frontier-vendor'
  | 'coding-plan'
  | 'cloud-relay'
  | 'local-gpu'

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
}

export interface ProviderRegionSpec {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly anthropicBaseUrl?: string
}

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
  readonly oauthTokenEnvs?: readonly string[]
  readonly defaultApiKey?: string
  readonly keyOptional?: boolean
  readonly flatRatePlan?: boolean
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
  readonly oauthTokenEnvs?: readonly string[]
  readonly configured: boolean
  readonly flatRatePlan: boolean
  readonly keyOptional: boolean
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
  ...(opts.cacheWritePerMillion === undefined ? {} : { cacheWritePerMillion: opts.cacheWritePerMillion }),
})

/** 29 verified Dec-23-2026 provider presets aligned with `yetone/magpie` & `models.dev`. */
export const PROVIDER_PRESETS: readonly ProviderPresetSpec[] = [
  {
    id: 'magpie',
    aliases: ['magpie-pool', 'magpie-gateway'],
    name: 'Magpie Subscription Pool',
    shortName: 'Magpie',
    category: 'subscription-gateway',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:3425/v1',
    anthropicBaseUrl: 'http://127.0.0.1:3425',
    baseUrlEnv: 'MAGPIE_BASE_URL',
    apiKeyEnvs: ['MAGPIE_API_KEY', 'MAGPIE_GATEWAY_KEY'],
    defaultApiKey: 'magpie',
    keyOptional: true,
    flatRatePlan: true,
    supportsLiveModels: true,
    docsUrl: 'https://github.com/yetone/magpie',
    note: 'Pool Claude Max, ChatGPT Pro, Copilot, GLM & Kimi Code into one local gateway',
    models: [
      m('group/smart', 'Magpie Smart Auto Pool', { vision: true }),
      m('group/opus-anywhere', 'Opus Anywhere (Pooled)', { vision: true }),
      m('claude/claude-fable-5-2', 'Claude Fable 5.2 (via Magpie)', { vision: true }),
      m('claude/claude-opus-5-5', 'Claude Opus 5.5 (via Magpie)', { vision: true }),
      m('claude/claude-sonnet-5-5', 'Claude Sonnet 5.5 (via Magpie)', { vision: true }),
      m('codex/gpt-6.2-astra', 'GPT-6.2 Astra (via Magpie)', { contextWindow: 1_050_000, vision: true }),
      m('codex/gpt-6.2-sol', 'GPT-6.2 Sol (via Magpie)', { contextWindow: 1_050_000, vision: true }),
      m('google/gemini-4-neon', 'Gemini 4 Neon (via Magpie)', { contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true }),
      m('deepseek/deepseek-flash', 'DeepSeek V4.1 Flash (via Magpie)', { contextWindow: 1_048_576, maxOutputTokens: 393_216 }),
      m('deepseek/deepseek-v4-pro', 'DeepSeek V4 Pro (via Magpie)', { contextWindow: 1_048_576, maxOutputTokens: 393_216 }),
      m('moonshot/kimi-k3.1-pro', 'Kimi K3.1 Pro (via Magpie)', { contextWindow: 1_048_576, maxOutputTokens: 1_048_576, vision: true }),
      m('zhipu/glm-5.4', 'GLM-5.4 (via Magpie)', { contextWindow: 1_000_000, maxOutputTokens: 131_072, vision: true }),
    ],
  },
  {
    id: 'github-copilot',
    aliases: ['copilot'],
    name: 'GitHub Copilot',
    shortName: 'Copilot',
    category: 'subscription-gateway',
    protocol: 'openai',
    baseUrl: 'https://api.githubcopilot.com',
    baseUrlEnv: 'COPILOT_BASE_URL',
    apiKeyEnvs: ['COPILOT_GITHUB_TOKEN'],
    // What the sign-in in the app brings back.
    oauthTokenEnvs: ['GITHUB_COPILOT_TOKEN'],
    flatRatePlan: true,
    supportsLiveModels: true,
    docsUrl: 'https://docs.github.com/copilot',
    keysUrl: 'https://github.com/settings/tokens',
    note: 'Flat-rate Copilot models across Claude, GPT-6, Gemini 4, and Grok 4.7',
    models: [
      m('claude-opus-5.5', 'Claude Opus 5.5', { vision: true }),
      m('claude-sonnet-5.5', 'Claude Sonnet 5.5', { vision: true }),
      m('claude-fable-5.2', 'Claude Fable 5.2', { vision: true }),
      m('claude-haiku-5.5', 'Claude Haiku 5.5', { vision: true }),
      m('gpt-6.2-astra', 'GPT-6.2 Astra', { contextWindow: 1_050_000, vision: true }),
      m('gpt-6.2-sol', 'GPT-6.2 Sol', { contextWindow: 1_050_000, vision: true }),
      m('gemini-4-neon', 'Gemini 4 Neon', { contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true }),
      m('gemini-4-carbon', 'Gemini 4 Carbon', { contextWindow: 1_048_576, maxOutputTokens: 32_768, vision: true }),
      m('grok-4.7', 'Grok 4.7', { contextWindow: 500_000, maxOutputTokens: 500_000, vision: true }),
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    shortName: 'Anthropic',
    category: 'frontier-vendor',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    apiKeyEnvs: ['ANTHROPIC_API_KEY'],
    oauthTokenEnvs: ['ANTHROPIC_OAUTH_TOKEN'],
    supportsLiveModels: true,
    docsUrl: 'https://docs.anthropic.com',
    keysUrl: 'https://console.anthropic.com/settings/keys',
    note: 'Native Messages API with ephemeral prompt caching & adaptive thinking',
    models: [
      m('claude-fable-5-2', 'Claude Fable 5.2', {
        releaseDate: '2026-11-09', vision: true, inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.2, cacheWritePerMillion: 10,
      }),
      m('claude-opus-5-5', 'Claude Opus 5.5', {
        releaseDate: '2026-09-22', vision: true, inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2, cacheWritePerMillion: 5,
      }),
      m('claude-sonnet-5-5', 'Claude Sonnet 5.5', {
        releaseDate: '2026-09-28', vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5,
      }),
      m('claude-haiku-5-5', 'Claude Haiku 5.5', {
        releaseDate: '2026-10-07', vision: true, inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.01, cacheWritePerMillion: 0.125,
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
    oauthTokenEnvs: ['OPENAI_OAUTH_TOKEN'],
    supportsLiveModels: true,
    docsUrl: 'https://platform.openai.com/docs',
    keysUrl: 'https://platform.openai.com/api-keys',
    note: 'GPT-6.2 Astra / Sol, 6.1 Terra, 6 Luna & Codex',
    models: [
      m('gpt-6.2-astra', 'GPT-6.2 Astra', {
        releaseDate: '2026-11-17', contextWindow: 1_050_000, vision: true, inputPerMillion: 8, outputPerMillion: 40, cacheReadPerMillion: 0.4, cacheWritePerMillion: 10,
      }),
      m('gpt-6.2-sol', 'GPT-6.2 Sol', {
        releaseDate: '2026-11-17', contextWindow: 1_050_000, vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5,
      }),
      m('gpt-6.1-terra', 'GPT-6.1 Terra', {
        releaseDate: '2026-10-26', contextWindow: 1_050_000, vision: true, inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.05, cacheWritePerMillion: 1.25,
      }),
      m('gpt-6.1-sol', 'GPT-6.1 Sol', {
        releaseDate: '2026-09-29', contextWindow: 1_050_000, vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.1,
      }),
      m('gpt-6-luna', 'GPT-6 Luna', {
        releaseDate: '2026-09-22', contextWindow: 1_050_000, vision: true, inputPerMillion: 0.1, outputPerMillion: 0.5, cacheReadPerMillion: 0.01,
      }),
      m('gpt-6-astra', 'GPT-6 Astra', {
        releaseDate: '2026-09-04', contextWindow: 1_050_000, vision: true, inputPerMillion: 10, outputPerMillion: 50, cacheReadPerMillion: 1,
      }),
      m('gpt-5.3-codex', 'GPT-5.3 Codex', {
        contextWindow: 1_050_000, vision: true, inputPerMillion: 2, outputPerMillion: 10, cacheReadPerMillion: 0.2,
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
    oauthTokenEnvs: ['GOOGLE_OAUTH_ACCESS_TOKEN'],
    supportsLiveModels: true,
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
    keysUrl: 'https://aistudio.google.com/apikey',
    note: 'Gemini 4 Neon, Carbon, Argon, Hydrogen & 3.8 Flash multimodal family',
    models: [
      m('gemini-4-neon', 'Gemini 4 Neon', {
        releaseDate: '2026-11-18', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true, inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.15,
      }),
      m('gemini-4-carbon', 'Gemini 4 Carbon', {
        releaseDate: '2026-11-10', contextWindow: 1_048_576, maxOutputTokens: 32_768, vision: true, inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2,
      }),
      m('gemini-4-argon', 'Gemini 4 Argon', {
        releaseDate: '2026-10-13', contextWindow: 1_048_576, maxOutputTokens: 32_768, vision: true, inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2,
      }),
      m('gemini-4-hydrogen', 'Gemini 4 Hydrogen', {
        releaseDate: '2026-11-12', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true, inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.075,
      }),
      m('gemini-3.8-flash', 'Gemini 3.8 Flash', {
        releaseDate: '2026-09-02', contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: true, inputPerMillion: 0.75, outputPerMillion: 3.75, cacheReadPerMillion: 0.075,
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
    note: 'V4.1 Flash 1017 & V4 Pro with 1M context and ultra-cheap cache hits',
    models: [
      // Flash sees pictures, V4 Pro doesn't: https://api-docs.deepseek.com/guides/vision/
      m('deepseek-flash', 'DeepSeek V4.1 Flash 1017', {
        releaseDate: '2026-10-17', contextWindow: 1_048_576, maxOutputTokens: 393_216, vision: true, inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.003,
      }),
      m('deepseek-v4-flash', 'DeepSeek V4 Flash', {
        releaseDate: '2026-10-17', contextWindow: 1_048_576, maxOutputTokens: 393_216, inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.003,
      }),
      m('deepseek-v4-flash-vision-exp', 'DeepSeek V4 Flash Vision Exp', {
        releaseDate: '2026-10-17', contextWindow: 1_048_576, maxOutputTokens: 393_216, vision: true, inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.003,
      }),
      m('deepseek-v4-pro', 'DeepSeek V4 Pro', {
        releaseDate: '2026-08-13', contextWindow: 1_048_576, maxOutputTokens: 393_216, inputPerMillion: 0.66, outputPerMillion: 1.98, cacheReadPerMillion: 0.022,
      }),
      m('deepseek-chat', 'DeepSeek Chat (Alias)', {
        contextWindow: 1_048_576, maxOutputTokens: 128_000, reasoning: false, inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.003,
      }),
      m('deepseek-reasoner', 'DeepSeek Reasoner (Alias)', {
        contextWindow: 1_048_576, maxOutputTokens: 128_000, inputPerMillion: 0.55, outputPerMillion: 2.19, cacheReadPerMillion: 0.14,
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
    oauthTokenEnvs: ['XAI_OAUTH_TOKEN'],
    supportsLiveModels: true,
    docsUrl: 'https://docs.x.ai',
    keysUrl: 'https://console.x.ai',
    note: 'Real-time Grok 4.7 / 4.6 / 4.3 with live pulse research capability',
    models: [
      m('grok-4.7', 'Grok 4.7', {
        releaseDate: '2026-09-21', contextWindow: 500_000, maxOutputTokens: 500_000, vision: true, inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.5,
      }),
      m('grok-4.6', 'Grok 4.6', {
        releaseDate: '2026-08-12', contextWindow: 500_000, maxOutputTokens: 500_000, vision: true, inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.5,
      }),
      m('grok-4.3', 'Grok 4.3', {
        releaseDate: '2026-04-17', contextWindow: 1_000_000, maxOutputTokens: 30_000, vision: true, inputPerMillion: 1.25, outputPerMillion: 2.5, cacheReadPerMillion: 0.2,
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
      m('kimi-k2.7-code', 'Kimi K2.7 Code', {
        releaseDate: '2026-06-12', contextWindow: 262_144, maxOutputTokens: 262_144, inputPerMillion: 0.95, outputPerMillion: 4, cacheReadPerMillion: 0.19,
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
        releaseDate: '2026-09-18', contextWindow: 1_000_000, maxOutputTokens: 131_072, inputPerMillion: 0.37, outputPerMillion: 1.25, cacheReadPerMillion: 0.075,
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
    models: [
      m('MiniMax-M3.1-Flash', 'MiniMax M3.1 Flash', {
        releaseDate: '2026-10-19', contextWindow: 1_000_000, maxOutputTokens: 524_288, inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.015,
      }),
      m('MiniMax-M3', 'MiniMax M3', {
        releaseDate: '2026-06-01', contextWindow: 1_000_000, maxOutputTokens: 524_288, inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.06,
      }),
      m('MiniMax-M2.7', 'MiniMax M2.7', {
        releaseDate: '2026-03-18', contextWindow: 204_800, maxOutputTokens: 131_072, inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.06,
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
        releaseDate: '2026-08-26', contextWindow: 1_000_000, maxOutputTokens: 131_072, inputPerMillion: 0.15, outputPerMillion: 0.47, cacheReadPerMillion: 0.016,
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
      m('muse-ember-1.0', 'Muse Ember 1.0', { releaseDate: '2026-11-09', vision: true }),
      m('muse-wonder-1.0', 'Muse Wonder 1.0', { releaseDate: '2026-10-12', vision: true }),
      m('muse-spark-1.3', 'Muse Spark 1.3', { releaseDate: '2026-09-02', vision: true }),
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
        releaseDate: '2026-10-05', contextWindow: 1_048_576, maxOutputTokens: 262_144, inputPerMillion: 0.7, outputPerMillion: 2.1, cacheReadPerMillion: 0.07,
      }),
      m('mistral-medium-2604', 'Mistral Medium 3.5', {
        releaseDate: '2026-04-28', contextWindow: 262_144, maxOutputTokens: 262_144, inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.15,
      }),
      m('mistral-small-2603', 'Mistral Small 4', {
        releaseDate: '2026-03-16', contextWindow: 262_144, maxOutputTokens: 256_000, inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.015,
      }),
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
      m('anthropic/claude-opus-5.5', 'Claude Opus 5.5', { vision: true, inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2 }),
      m('google/gemini-4-neon', 'Gemini 4 Neon', { contextWindow: 1_048_576, vision: true, inputPerMillion: 3, outputPerMillion: 15 }),
      m('openai/gpt-6.2-astra', 'GPT-6.2 Astra', { contextWindow: 1_050_000, vision: true, inputPerMillion: 8, outputPerMillion: 40 }),
      m('deepseek/deepseek-v4.1-flash-1017', 'DeepSeek V4.1 Flash 1017', { contextWindow: 1_048_576, inputPerMillion: 0.15, outputPerMillion: 0.6 }),
      m('meta/muse-spark-1.3', 'Muse Spark 1.3', { vision: true }),
      m('google/gemma-4-31b-it:free', 'Gemma 4 31B (Free)', { contextWindow: 131_072, reasoning: false }),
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
      m('anthropic/claude-sonnet-5.5', 'Claude Sonnet 5.5 (Vercel)', { vision: true }),
      m('openai/gpt-6.2-sol', 'GPT-6.2 Sol (Vercel)', { vision: true }),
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
      m('openai/gpt-oss-120b', 'GPT-OSS 120B (Groq)', { contextWindow: 131_072 }),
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
    id: 'pc-gpu',
    name: 'Tunneled Home PC GPU',
    shortName: 'PC GPU',
    category: 'local-gpu',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:21434/v1',
    baseUrlEnv: 'SOVEREIGN_PC_LLM_URL',
    apiKeyEnvs: ['SOVEREIGN_PC_LLM_API_KEY'],
    defaultApiKey: 'local-pc',
    keyOptional: true,
    flatRatePlan: true,
    supportsLiveModels: true,
    docsUrl: 'https://github.com/establishmyass/nyx-sovereign-os',
    note: 'Zero-egress home GPU routed via sovereign-pc-bridge',
    models: [
      m('local-model', 'PC GPU Auto Model', { contextWindow: 131_072, maxOutputTokens: 32_768 }),
      m('gemma-4-31b-it', 'Gemma 4 31B IT (Local)', { contextWindow: 131_072, maxOutputTokens: 32_768, vision: true }),
      m('qwen3.8-flash', 'Qwen3.8 Flash (Local)', { contextWindow: 131_072, maxOutputTokens: 32_768 }),
      m('deepseek-v4-flash', 'DeepSeek V4 Flash (Local)', { contextWindow: 131_072, maxOutputTokens: 32_768 }),
    ],
  },
  {
    id: 'ollama',
    name: 'Ollama',
    shortName: 'Ollama',
    category: 'local-gpu',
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
    category: 'local-gpu',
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

export function enrichRawModelId(providerId: string, modelId: string, displayName?: string): CatalogModelSpec {
  const exact = findCatalogModel(providerId, modelId)
  if (exact !== undefined) {
    return displayName && displayName.trim().length > 0 ? { ...exact, name: displayName.trim() } : exact
  }
  const lower = modelId.toLowerCase()
  const isVision = /vision|omni|vl|gemini|claude|gpt-6|gpt-5|gpt-4o|grok-4|glm-5\.4|glm-5\.3-flash|kimi-k3|muse-|qwen4-max/i.test(lower)
  const isReasoning = !/flash-lite|nano|mini-tts|embed|whisper|tts|image|video|rerank/i.test(lower)
  return {
    id: modelId,
    name: displayName && displayName.trim().length > 0 ? displayName.trim() : modelId,
    contextWindow: /deepseek|claude|gpt-6|gpt-5\.6|gemini|qwen4|kimi-k3|glm-5|minimax-m3|mistral-large-4/i.test(lower) ? 1_000_000 : 128_000,
    maxOutputTokens: /deepseek-v4|deepseek-flash/i.test(lower) ? 393_216 : 65_536,
    reasoning: isReasoning,
    vision: isVision,
    toolCall: true,
    inputPerMillion: 0,
    outputPerMillion: 0,
    cacheReadPerMillion: 0,
  }
}
