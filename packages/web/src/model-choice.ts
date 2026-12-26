/**
 * The AI models that the owner can choose in the app, and which of them does which work.
 * @module @nyx-os/web/model-choice
 */

import { findProviderPreset, splitRoute, type NyxLlmService } from '@nyx-os/llm'
import { estimateUsageCostUsd, resolveModelPricing, type ModelRoleId, type NyxRouterService } from '@nyx-os/router'

/** The roles that talk with the owner or work for them. Background jobs always use the cheapest model. */
export const WORKING_ROLES: readonly ModelRoleId[] = ['coordinator', 'architect', 'coder', 'researcher', 'companion']

export type ModelChoiceId = 'fast' | 'mixed' | 'best'
export const CHOICE_IDS: readonly ModelChoiceId[] = ['fast', 'mixed', 'best']

export interface ProviderTierPair {
  readonly provider: string
  readonly label: string
  readonly fast: string
  readonly best: string
  /** The key that the owner can paste in the app. Without it, the provider is set up in another way. */
  readonly key?: string
  /** What sets it apart, for somebody who has never heard of it. */
  readonly about?: string
  /** Where the money goes in before a key works. */
  readonly pay?: string
  /** The two that stood here before. Whoever chose them keeps them until they choose again. */
  readonly before?: { readonly fast: string, readonly best: string }
}

/** The prices and the pages behind them stand in packages/llm/src/catalog.ts. */
export const PROVIDER_TIERS: readonly ProviderTierPair[] = [
  { provider: 'deepseek', label: 'DeepSeek', fast: 'deepseek/deepseek-flash', best: 'deepseek/deepseek-v4-pro', key: 'DEEPSEEK_API_KEY', about: 'Capable for little money. Only its fast model sees pictures.', pay: 'Under Top up, add a few dollars. Without them the key doesn\'t work.' },
  { provider: 'anthropic', label: 'Anthropic', fast: 'anthropic/claude-sonnet-5-6', best: 'anthropic/claude-opus-5-6', key: 'ANTHROPIC_API_KEY', about: 'Careful with long work. Sees pictures.', pay: 'Under Billing, buy some credits. A Claude plan doesn\'t count for this.', before: { fast: 'anthropic/claude-sonnet-5-5', best: 'anthropic/claude-opus-5-5' } },
  { provider: 'openai', label: 'OpenAI', fast: 'openai/gpt-6-luna', best: 'openai/gpt-6.3-astra', key: 'OPENAI_API_KEY', about: 'Sees pictures, and the same key understands voice messages.', pay: 'Under Billing, add some credit. A ChatGPT plan doesn\'t count for this.', before: { fast: 'openai/gpt-6-luna', best: 'openai/gpt-6.2-astra' } },
  { provider: 'google', label: 'Google Gemini', fast: 'google/gemini-helium', best: 'google/gemini-4-neon', key: 'GEMINI_API_KEY', about: 'Sees pictures, and the same key understands voice messages.', before: { fast: 'google/gemini-3.8-flash', best: 'google/gemini-4-neon' } },
  { provider: 'xai', label: 'xAI', fast: 'xai/grok-4.3', best: 'xai/grok-4.7', key: 'XAI_API_KEY', about: 'Grok, from the company behind X.', pay: 'Add some credit under Billing.' },
  { provider: 'openrouter', label: 'OpenRouter', fast: 'openrouter/deepseek/deepseek-v4.1-flash-1214', best: 'openrouter/anthropic/claude-opus-5.6', key: 'OPENROUTER_API_KEY', about: 'One key for the models of many companies.', pay: 'Add some credits there first.', before: { fast: 'openrouter/deepseek/deepseek-v4.1-flash-1017', best: 'openrouter/anthropic/claude-opus-5.5' } },
]

export function normalizeTierProvider(provider: string): string {
  const lower = provider.trim().toLowerCase()
  if (lower === 'gemini' || lower === 'google-ai-ultra') return 'google'
  if (lower === 'deepseek-official') return 'deepseek'
  return lower
}

export function routeForChoice(pair: Pick<ProviderTierPair, 'fast' | 'best'>, choice: ModelChoiceId, role: ModelRoleId): string {
  if (choice === 'fast') return pair.fast
  if (choice === 'best') return pair.best
  return role === 'architect' || role === 'researcher' ? pair.best : pair.fast
}

/** What a provider is called in the app. One of the owner's own has the name that they gave it. */
export const providerName = (router: NyxRouterService, provider: string): string => router.listCustomProviders().find(item => item.id === provider)?.name
  ?? PROVIDER_TIERS.find(item => item.provider === normalizeTierProvider(provider))?.label ?? findProviderPreset(provider)?.name ?? provider

/** Who really answers the owner, also when it is none of the usual ones. Empty without a key. */
export function thinksWith(router: NyxRouterService, llm: NyxLlmService | undefined): string {
  const { provider } = splitRoute(router.resolveRolePlan('coordinator').primaryRoute)
  return llm?.isProviderConfigured(provider) === true ? providerName(router, provider) : ''
}

/** The provider that answers the owner now, or the first one that could. */
export function activePair(router: NyxRouterService, llm: NyxLlmService | undefined): ProviderTierPair {
  const { provider } = splitRoute(router.resolveRolePlan('coordinator').primaryRoute)
  const current = PROVIDER_TIERS.find(entry => entry.provider === normalizeTierProvider(provider))
  if (current !== undefined && llm?.isProviderConfigured(current.provider) === true) return current
  return PROVIDER_TIERS.find(entry => llm?.isProviderConfigured(entry.provider) === true) ?? (PROVIDER_TIERS[0] as ProviderTierPair)
}

/** Which of the three choices fits what really answers, or `custom` when none does. */
export function readModelChoice(router: NyxRouterService): ModelChoiceId | 'custom' {
  const routes = WORKING_ROLES.map(role => [role, router.resolveRolePlan(role).primaryRoute] as const)
  for (const pair of PROVIDER_TIERS.flatMap(({ before, ...now }) => before === undefined ? [now] : [now, before])) {
    for (const choice of CHOICE_IDS) {
      if (routes.every(([role, route]) => route === routeForChoice(pair, choice, role))) return choice
    }
  }
  return 'custom'
}

export function chooseModels(router: NyxRouterService, pair: ProviderTierPair, choice: ModelChoiceId): void {
  for (const role of WORKING_ROLES) {
    const primaryRoute = routeForChoice(pair, choice, role)
    router.setRoleRoute(role, { primaryRoute, fallbackRoute: primaryRoute === pair.fast ? pair.best : pair.fast })
  }
}

/** The page where the owner makes a key. */
export const keyPage = (provider: string): string => findProviderPreset(provider)?.keysUrl ?? ''

/**
 * What a busy day costs with this model, by its price. Measured on a day with some twenty requests for mail, calendar,
 * research and writing: about 700,000 tokens to read, a third of them again, and 30,000 to write.
 */
export function dayCost(route: string): number {
  const { provider, model } = splitRoute(route)
  return estimateUsageCostUsd(resolveModelPricing(provider, model), 470_000, 30_000, 230_000)
}
