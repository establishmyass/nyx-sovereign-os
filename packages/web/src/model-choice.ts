/**
 * The AI models that the owner can choose in the app, and which of them does which work.
 * @module @nyx-os/web/model-choice
 */

import { findProviderPreset, splitRoute, type NyxLlmService } from '@nyx-os/llm'
import { estimateUsageCostUsd, familyOf, resolveModelPricing, type ModelRoleId, type NyxRouterService } from '@nyx-os/router'

/** The Fast / Mixed / Best presets apply to conversation and reasoning work. */
export const WORKING_ROLES: readonly ModelRoleId[] = ['coordinator', 'architect', 'coder', 'researcher', 'companion']

export const selectionEffort = (route: string): 'max' | '' =>
  route === 'deepseek/deepseek-flash' || route === 'google/gemini-4-neon' ? 'max' : ''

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
  /** The two that stood here before. Whoever chose them keeps them, in their newest versions, until they choose again. */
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

/** The same providers with the newest versions of these models that each one offers. */
export const tiersOf = (router: NyxRouterService): ProviderTierPair[] => PROVIDER_TIERS.map(pair => withNewest(router, pair))

const PAIRS_EVER: readonly ProviderTierPair[] = PROVIDER_TIERS.flatMap(pair => pair.before === undefined ? [pair] : [pair, { ...pair, ...pair.before }])
/** Also those that stood here before, for reading what an owner chose then. */
export const everyPair = (router: NyxRouterService): ProviderTierPair[] => PAIRS_EVER.map(pair => withNewest(router, pair))

function withNewest(router: NyxRouterService, pair: ProviderTierPair): ProviderTierPair {
  const [fast, best] = router.newestPair(pair.fast, pair.best)
  return { ...pair, fast, best }
}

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
  const tiers = tiersOf(router)
  const current = tiers.find(entry => entry.provider === normalizeTierProvider(provider))
  if (current !== undefined && llm?.isProviderConfigured(current.provider) === true) return current
  return tiers.find(entry => llm?.isProviderConfigured(entry.provider) === true) ?? (tiers[0] as ProviderTierPair)
}

// Include stored alternatives even during a cooldown and when a key is temporarily missing.
// An earlier "one model" selection may have left a second provider on a hidden research role.
export function savedBackupProviders(router: NyxRouterService): string[] {
  const ids = router.listRoleRoutes().flatMap(entry => {
    if (!entry.isByHand) return []
    const alternate = splitRoute(entry.fallbackRoute).provider
    return alternate !== splitRoute(entry.primaryRoute).provider ? [alternate] : []
  })
  return [...new Set(ids)].map(id => providerName(router, id))
}

/** A single manually selected route remains pinned when its owner rotates a key. */
export function pinnedModel(router: NyxRouterService): { route: string, effort: string } | undefined {
  const roles = router.listRoleRoutes()
  const first = roles[0]
  if (first && roles.every(entry => entry.isByHand && entry.primaryRoute === first.primaryRoute && entry.fallbackRoute === first.primaryRoute)) {
    return { route: first.primaryRoute, effort: roles.every(entry => entry.effort === first.effort) ? first.effort ?? '' : 'custom' }
  }
  return undefined
}

/** Which of the three choices fits what really answers, or `custom` when none does. */
export function readModelChoice(router: NyxRouterService): ModelChoiceId | 'custom' {
  const routes = WORKING_ROLES.map(role => [role, router.resolveRolePlan(role).primaryRoute] as const)
  for (const pair of everyPair(router)) {
    for (const choice of CHOICE_IDS) {
      if (routes.every(([role, route]) => route === routeForChoice(pair, choice, role))) return choice
    }
  }
  return 'custom'
}

export function chooseModels(router: NyxRouterService, pair: ProviderTierPair, choice: ModelChoiceId): void {
  for (const role of WORKING_ROLES) {
    const primaryRoute = routeForChoice(pair, choice, role)
    router.setRoleRoute(role, { primaryRoute, fallbackRoute: primaryRoute === pair.fast ? pair.best : pair.fast, isByHand: false, effort: '' })
  }
}

/**
 * In a home from before nobody wrote down who chose a model. When all of them together are Fast, Mixed or Best, maybe
 * with older versions of the models, it was that choice. Otherwise they count as chosen one by one, and stay.
 */
export function settleOldRoutes(router: NyxRouterService): void {
  if (!router.hasUnsettledRoutes()) return
  const routes = new Map(router.listRoleRoutes().map(item => [item.role, item.primaryRoute]))
  const isSame = (a: string, b: string): boolean => a === b || (familyOf(a) !== undefined && familyOf(a)?.name === familyOf(b)?.name)
  const choices = PAIRS_EVER.flatMap(pair => CHOICE_IDS.map(choice => ({ pair, choice })))
  const find = (isIt: (route: string, wanted: string) => boolean) => choices.find(({ pair, choice }) => WORKING_ROLES.every((role) => {
    const [route, wanted] = [routes.get(role) ?? '', routeForChoice(pair, choice, role)]
    // Where fast and best are two versions of one model, only the exact one tells them apart.
    return route === wanted || (!isSame(pair.fast, pair.best) && isIt(route, wanted))
  }))
  const fits = find(() => false) ?? find(isSame)
  if (fits !== undefined) chooseModels(router, withNewest(router, fits.pair), fits.choice)
  // Otherwise the next start would take a model that they name later for a part of that choice.
  router.settleRoutes()
}

/** The page where the owner makes a key. */
export const keyPage = (provider: string): string => findProviderPreset(provider)?.keysUrl ?? ''

/**
 * What a busy day costs with this model, by its price. Measured on a day with some twenty requests for mail, calendar,
 * research and writing: about 700,000 tokens to read, a third of them again, and 30,000 to write.
 */
export function dayCost(route: string): number {
  const { provider, model } = splitRoute(route)
  // The long-context threshold applies per request, even in this twenty-request example.
  return 20 * estimateUsageCostUsd(resolveModelPricing(provider, model), 23_500, 1_500, 11_500)
}
