/**
 * What a model costs, in USD per 1M tokens. The prices stand in the catalog of `@nyx-os/llm`, with their sources.
 * @module @nyx-os/router/pricing
 */

import { PROVIDER_PRESETS, findCatalogModel, findProviderPreset, plainModelName, type CatalogModelSpec } from '@nyx-os/llm'
import type { ModelPricingRule } from './types.ts'

const OWN_SERVER_PATTERN = /(?:^|[/:])(?:ollama|vllm|sglang|lmstudio|local)(?:$|[/:])/i

const FREE: ModelPricingRule = { pattern: 'free', inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0 }
/** For an address of the owner's own, which nobody has a price for. */
const FALLBACK_PRICING: ModelPricingRule = { pattern: 'default', inputPerMillion: 1.0, outputPerMillion: 3.0, cacheReadPerMillion: 0.2 }

const costOf = ({ inputPerMillion, outputPerMillion }: CatalogModelSpec): number => inputPerMillion + outputPerMillion
const hasPrice = (model: CatalogModelSpec): boolean => costOf(model) > 0
const ruleOf = ({ id, inputPerMillion, outputPerMillion, cacheReadPerMillion, cacheWritePerMillion, longContext }: CatalogModelSpec): ModelPricingRule => ({
  pattern: id, inputPerMillion, outputPerMillion, cacheReadPerMillion,
  ...(longContext === undefined ? {} : { longContext }),
  ...(cacheWritePerMillion === undefined ? {} : { cacheWritePerMillion }),
})

/** Metered agents may only use exact catalog entries with published rates, never aliases or estimates. */
export function meteredModel(provider: string, model: string): CatalogModelSpec | undefined {
  const spec = findProviderPreset(provider)?.models.find(item => item.id === model)
  return spec !== undefined && hasPrice(spec) ? spec : undefined
}

/** Retain the five-minute cache estimate for providers without a write price. */
export function cacheWriteRate(rule: Pick<ModelPricingRule, 'cacheWritePerMillion' | 'inputPerMillion'>): number {
  return rule.cacheWritePerMillion ?? rule.inputPerMillion * 1.25
}

type Rates = Omit<ModelPricingRule, 'pattern'>

/** A long prompt changes the rates of the whole request. The same function prices reservations and receipts. */
export function ratesForInput(rule: Rates, prompt: number): Rates {
  const tier = rule.longContext
  if (!tier || prompt < tier.fromInputTokens) return rule
  return {
    inputPerMillion: rule.inputPerMillion * tier.inputAndCache,
    cacheReadPerMillion: rule.cacheReadPerMillion * tier.inputAndCache,
    cacheWritePerMillion: cacheWriteRate(rule) * tier.inputAndCache,
    outputPerMillion: rule.outputPerMillion * tier.output,
  }
}

/** Only for approved accounts, so no list offers them. https://developers.openai.com/api/docs/pricing#cyber-models */
const APPROVED_ONLY: readonly ModelPricingRule[] = [
  { pattern: 'gpt-6-2-cyber', inputPerMillion: 40, outputPerMillion: 200, cacheReadPerMillion: 2 },
  { pattern: 'gpt-6-cyber', inputPerMillion: 20, outputPerMillion: 100, cacheReadPerMillion: 2 },
]

/** Every model that has a price, by its plain name. The maker's own price comes before a reseller's. */
const PRICED = new Map<string, ModelPricingRule>([
  ...PROVIDER_PRESETS.filter(({ category }) => category !== 'frontier-vendor'),
  ...PROVIDER_PRESETS.filter(({ category }) => category === 'frontier-vendor'),
].flatMap(({ models }) => models.filter(hasPrice).map(model => [plainModelName(model.id), ruleOf(model)] as const)))
for (const rule of APPROVED_ONLY) PRICED.set(rule.pattern, rule)

/**
 * Resolve pricing rates for a provider and model pair, checking custom overrides first. A model that nobody knows costs
 * as much as the most expensive one of its provider, so that a limit never lets more through than the owner allowed.
 * @param provider - route provider name.
 * @param model - model identifier.
 * @param customRules - user-supplied rules checked ahead of the catalog.
 * @returns matched {@link ModelPricingRule}.
 */
export function resolveModelPricing(
  provider: string,
  model: string,
  customRules: readonly ModelPricingRule[] = [],
): ModelPricingRule {
  const haystack = `${provider}/${model}`.toLowerCase()
  const own = customRules.find(rule => haystack.includes(rule.pattern.toLowerCase()))
  if (own !== undefined) return own
  const preset = findProviderPreset(provider)
  if (preset?.flatRatePlan === true || isOwnServerRoute(provider, model) || model.toLowerCase().endsWith(':free')) return FREE
  const listed = findCatalogModel(provider, model)
  const known = listed !== undefined && hasPrice(listed) ? ruleOf(listed) : PRICED.get(plainModelName(model))
  if (known !== undefined) return known
  const dearest = (preset?.models ?? []).filter(hasPrice).toSorted((a, b) => costOf(b) - costOf(a))[0]
  return dearest === undefined ? FALLBACK_PRICING : ruleOf(dearest)
}

/**
 * Estimate USD cost for one call's token counts.
 * @param rule - resolved pricing rates.
 * @param inputTokens - prompt tokens (excluding cached read tokens when provider separates them).
 * @param outputTokens - completion tokens.
 * @param cacheReadTokens - cached prompt tokens.
 * @param cacheWriteTokens - ephemeral prompt cache creation tokens.
 * @returns estimated cost in USD. Keep sub-microdollar token charges until they are aggregated.
 */
export function estimateUsageCostUsd(
  rule: ModelPricingRule,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number = 0,
): number {
  const uncachedInput = Math.max(0, inputTokens)
  const rates = ratesForInput(rule, uncachedInput + Math.max(0, cacheReadTokens) + Math.max(0, cacheWriteTokens))
  const total =
    (uncachedInput / 1_000_000) * rates.inputPerMillion
    + (Math.max(0, outputTokens) / 1_000_000) * rates.outputPerMillion
    + (Math.max(0, cacheReadTokens) / 1_000_000) * rates.cacheReadPerMillion
    + (Math.max(0, cacheWriteTokens) / 1_000_000) * cacheWriteRate(rates)
  return Number(total.toFixed(12))
}

/**
 * Return whether `(provider, model)` points at a server of the owner's own, which costs nothing.
 * @param provider - route provider id.
 * @param model - model identifier.
 * @returns `true` for routes without a price.
 */
export function isOwnServerRoute(provider: string, model: string): boolean {
  return OWN_SERVER_PATTERN.test(`${provider}/${model}`)
}
