/**
 * What a provider tells about its models itself. Each one tells something else, and what it leaves out stays open, so
 * that nobody takes a guess for its word.
 * @module @nyx-os/llm/live-models
 */

export interface LiveModel {
  readonly id: string
  readonly name?: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly vision?: boolean
  readonly reasoning?: boolean
  readonly inputPerMillion?: number
  readonly outputPerMillion?: number
  readonly cacheReadPerMillion?: number
  readonly cacheWritePerMillion?: number
}

type Json = Readonly<Record<string, unknown>>
const object = (value: unknown): Json => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {}
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
/** The first that says something. */
const size = (...values: unknown[]): number | undefined => values.find((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0)
const flag = (...values: unknown[]): boolean | undefined => values.find((value): value is boolean => typeof value === 'boolean')
const seesIn = (kinds: unknown): boolean | undefined => Array.isArray(kinds) ? kinds.includes('image') : undefined
/** OpenRouter writes dollars for one token, as text. A price below zero means that it depends. */
const perMillion = (value: unknown): number | undefined => {
  const usd = typeof value === 'string' && value !== '' ? Number(value) : Number.NaN
  return Number.isFinite(usd) && usd >= 0 ? Number((usd * 1_000_000).toFixed(6)) : undefined
}

/** Reads the answer of `/models`, in the shapes of Anthropic, Google, Mistral, Moonshot, Groq, OpenRouter and OpenAI. */
export function readLiveModels(body: unknown): LiveModel[] {
  const { data, models } = object(body)
  const found = new Map<string, LiveModel>()
  for (const entry of Array.isArray(data) ? data : Array.isArray(models) ? models : Array.isArray(body) ? body : []) {
    const item = object(entry)
    const id = (text(item.id) ?? text(item.name) ?? '').replace(/^models\//, '')
    // Google lists models that only measure or draw beside those that answer.
    const { supportedGenerationMethods: ways } = item
    if (id === '' || found.has(id) || (Array.isArray(ways) && !ways.includes('generateContent'))) continue
    const can = object(item.capabilities)
    const price = object(item.pricing)
    const about = {
      name: text(item.display_name) ?? text(item.displayName) ?? (item.id === undefined ? undefined : text(item.name)),
      contextWindow: size(item.max_input_tokens, item.inputTokenLimit, item.context_length, item.max_context_length, item.context_window),
      maxOutputTokens: size(item.max_tokens, item.outputTokenLimit, item.max_completion_tokens, object(item.top_provider).max_completion_tokens),
      vision: flag(object(can.image_input).supported, can.vision, item.supports_image_in, seesIn(object(item.architecture).input_modalities), seesIn(item.input_modalities)),
      reasoning: flag(object(can.thinking).supported, can.reasoning, item.thinking, item.supports_reasoning),
      inputPerMillion: perMillion(price.prompt),
      outputPerMillion: perMillion(price.completion),
      cacheReadPerMillion: perMillion(price.input_cache_read),
      cacheWritePerMillion: perMillion(price.input_cache_write),
    }
    found.set(id, { id, ...Object.fromEntries(Object.entries(about).filter(([, value]) => value !== undefined)) } as LiveModel)
  }
  return [...found.values()]
}
