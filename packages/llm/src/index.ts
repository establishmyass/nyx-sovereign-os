/**
 * @nyx-os/llm — unified multi-provider streaming gateway with dynamic endpoints,
 * kernel waterfall interception (router/budget/cooldowns), and pre-token failover.
 * @module @nyx-os/llm
 */

import { BaseNyxService, type CredentialsVault } from '@nyx-os/kernel'
import {
  findCatalogModel,
  PROVIDER_PRESETS,
  enrichRawModelId,
  findProviderPreset,
  type CatalogModelSpec,
  type CustomProviderRecord,
  type DiscoveredModelsResult,
  type ProviderStatusView,
} from './catalog.ts'
import { streamAnthropic } from './drivers/anthropic.ts'
import { streamGemini } from './drivers/gemini.ts'
import { streamOpenAiCompatible } from './drivers/openai.ts'
import { readLiveModels, type LiveModel } from './live-models.ts'
import { LlmAnswerError, explainLlmProblem, providerLabel, type LlmProblem } from './problems.ts'
import {
  LlmHttpError,
  splitRoute,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type LlmToolCall,
  type LlmTurnOutput,
  type LlmUsage,
  type ProviderProtocol,
  type ResolvedEndpoint,
} from './types.ts'

export {
  PROVIDER_PRESETS,
  enrichRawModelId,
  findCatalogModel,
  findProviderPreset,
  type CatalogModelSpec,
  type CustomProviderRecord,
  type DiscoveredModelsResult,
  type ProviderCategory,
  type ProviderPresetSpec,
  type ProviderRegionSpec,
  type ProviderStatusView,
} from './catalog.ts'
export { buildAnthropicPayload } from './drivers/anthropic.ts'
export { sanitizeGeminiSchema } from './drivers/gemini.ts'
export { readArguments } from './drivers/request.ts'
export type { LiveModel } from './live-models.ts'
export { RETRYABLE_HTTP_STATUSES, fetchWithRetry } from './retry.ts'
export { LASTING_PROBLEMS, LlmAnswerError, explainLlmProblem, providerLabel, type LlmProblem, type LlmProblemKind } from './problems.ts'
export {
  LlmHttpError,
  splitRoute,
  type LlmAttachment,
  type LlmMessage,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type LlmToolCall,
  type LlmTurnOutput,
  type LlmUsage,
  type ProviderProtocol,
  type ReasoningEffort,
  type ResolvedEndpoint,
} from './types.ts'

/** Map catalog model identifiers to live production API model IDs when a provider returns 400/404 model-not-found. */
export function resolveLiveProductionModel(
  provider: string,
  requestedModel: string,
  overrideModel?: string,
): string | undefined {
  if (overrideModel !== undefined && overrideModel.trim().length > 0 && overrideModel.trim() !== requestedModel) {
    return overrideModel.trim()
  }
  const p = provider.trim().toLowerCase()
  let candidate: string | undefined
  if (p === 'deepseek' || p === 'deepseek-official') {
    // The current names first, then the old alias for relays that still use it.
    candidate = /pro|reasoner/i.test(requestedModel) ? 'deepseek-v4-pro' : 'deepseek-flash'
    if (candidate === requestedModel) candidate = 'deepseek-chat'
  } else if (p === 'anthropic') {
    const dashed = requestedModel.replace(/(\d)\.(\d)/g, '$1-$2')
    if (dashed !== requestedModel) candidate = dashed
    else candidate = /haiku/i.test(requestedModel) ? 'claude-haiku-5-5' : (/opus/i.test(requestedModel) ? 'claude-opus-5-5' : 'claude-sonnet-5-5')
  } else if (p === 'openai' || p === 'openai-codex') {
    if (/6\.3/.test(requestedModel)) candidate = 'gpt-6.2-astra'
    else if (/mini|luna|fast/i.test(requestedModel)) candidate = 'gpt-6-luna'
    else if (/terra/i.test(requestedModel)) candidate = 'gpt-6.1-terra'
    else candidate = /sol|codex/i.test(requestedModel) ? 'gpt-6.2-sol' : 'gpt-6.2-astra'
  } else if (p === 'google' || p === 'google-ai-ultra') {
    candidate = /lite/i.test(requestedModel) ? 'gemini-3.5-flash-lite' : (/flash/i.test(requestedModel) ? 'gemini-3.8-flash' : 'gemini-4-neon')
  } else if (p === 'xai') {
    candidate = /mini|fast|4\.6/i.test(requestedModel) ? 'grok-4.6' : 'grok-4.7'
  } else if (p === 'moonshot' || p === 'kimi' || p === 'moonshot-cn' || p === 'kimi-code') {
    candidate = 'kimi-k3.1-pro'
  } else if (p === 'zai' || p === 'zhipu' || p === 'glm-coding') {
    candidate = /flash/i.test(requestedModel) ? 'glm-5.3-flash' : 'glm-5.4'
  } else if (p === 'minimax' || p === 'minimax-cn') {
    candidate = 'MiniMax-M3.1-Flash'
  } else if (p === 'qwen' || p === 'alibaba' || p === 'dashscope' || p === 'qwen-token-plan') {
    candidate = /flash/i.test(requestedModel) ? 'qwen3.8-flash' : 'qwen4-max'
  }
  return candidate !== undefined && candidate !== requestedModel ? candidate : undefined
}

/** What came out of a real question to a model. */
export type ModelTrial =
  | { readonly works: true, readonly provider: string, readonly model: string, readonly text: string, readonly ms: number }
  | { readonly works: false, readonly provider: string, readonly model: string, readonly problem: LlmProblem, readonly ms: number }

export type DynamicEndpointResolver = (model: string) => Promise<ResolvedEndpoint | undefined> | ResolvedEndpoint | undefined
export type StreamDriver = (endpoint: ResolvedEndpoint, req: LlmStreamRequest) => AsyncGenerator<LlmStreamEvent, void>
/** Talks to the AI models. They run on API keys. A personal plan works only inside the company's own programs, so none is used here. */
export class NyxLlmService extends BaseNyxService {
  private readonly endpointOverrides = new Map<string, DynamicEndpointResolver>()
  private readonly customDrivers = new Map<string, StreamDriver>()
  private readonly customProviders = new Map<string, CustomProviderRecord>()
  private readonly liveModelsCache = new Map<string, DiscoveredModelsResult>()
  /** What the providers said about their models, by provider and model. */
  private readonly told = new Map<string, LiveModel>()
  private readonly verifiedModelAliases = new Map<string, string>()
  private readonly problems = new Map<string, LlmProblem & { readonly at: number }>()

  constructor() {
    super('llm')
  }

  /** Register a dynamic endpoint resolver (for a provider whose address isn't fixed). */
  setDynamicEndpointResolver(provider: string, resolver: DynamicEndpointResolver): void {
    this.endpointOverrides.set(provider.trim().toLowerCase(), resolver)
  }

  /** Register a custom streaming driver for testing or private protocols. */
  setDriver(provider: string, driver: StreamDriver): void {
    this.customDrivers.set(provider.trim().toLowerCase(), driver)
  }

  hasCustomDriver(provider: string): boolean {
    return this.customDrivers.has(provider.trim().toLowerCase())
  }

  upsertCustomProvider(record: CustomProviderRecord): void {
    const id = record.id.trim().toLowerCase()
    // Another address has other models.
    if (this.customProviders.get(id)?.baseUrl !== record.baseUrl) this.forgetModels(id)
    this.customProviders.set(id, { ...record, id })
  }

  removeCustomProvider(id: string): boolean {
    const key = id.trim().toLowerCase()
    this.forgetModels(key)
    return this.customProviders.delete(key)
  }

  listCustomProviders(): CustomProviderRecord[] {
    return [...this.customProviders.values()]
  }

  private firstConfiguredSecret(names: readonly string[] | undefined): string | undefined {
    if (names === undefined) return undefined
    for (const key of names) {
      const value = this.resolveSecret(key)
      if (value !== undefined && value.trim().length > 0) return value.trim()
    }
    return undefined
  }

  /** Return true when the given provider has a custom driver or configured Vault/env credential. */
  isProviderConfigured(provider: string): boolean {
    const p = provider.trim().toLowerCase()
    if (this.customDrivers.has(p)) return true
    const custom = this.customProviders.get(p)
    if (custom !== undefined) {
      if (custom.apiKeyEnv !== undefined && custom.apiKeyEnv.trim().length > 0) {
        return Boolean(this.resolveSecret(custom.apiKeyEnv.trim()))
      }
      return true
    }
    const preset = findProviderPreset(p)
    if (preset !== undefined) {
      if (this.firstConfiguredSecret(preset.apiKeyEnvs) !== undefined) return true
      if (preset.keyOptional === true && preset.baseUrlEnv !== undefined) {
        return Boolean(this.resolveSecret(preset.baseUrlEnv)?.trim())
      }
      return false
    }
    return Boolean(this.resolveSecret(`${p.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`))
  }

  private resolveSecret(key: string): string | undefined {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    return vault !== undefined ? vault.resolve(key) : process.env[key]
  }

  async resolveEndpoint(route: string): Promise<ResolvedEndpoint> {
    const { provider, model: rawModel } = splitRoute(route)
    const model = this.verifiedModelAliases.get(`${provider}/${rawModel}`) ?? rawModel
    const dynamic = this.endpointOverrides.get(provider)
    if (dynamic !== undefined) {
      const resolved = await dynamic(model)
      if (resolved !== undefined) return resolved
    }
    const custom = this.customProviders.get(provider)
    if (custom !== undefined) {
      const apiKey = custom.apiKeyEnv ? this.resolveSecret(custom.apiKeyEnv) : undefined
      return {
        provider: custom.id,
        model,
        baseUrl: custom.baseUrl,
        protocol: custom.protocol,
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(custom.headers === undefined ? {} : { extraHeaders: custom.headers }),
      }
    }
    const preset = findProviderPreset(provider)
    if (preset !== undefined) {
      const apiKey = this.firstConfiguredSecret(preset.apiKeyEnvs)
      const envBaseUrl = preset.baseUrlEnv !== undefined ? this.resolveSecret(preset.baseUrlEnv)?.trim() : undefined
      const baseUrl = envBaseUrl && envBaseUrl.length > 0 ? envBaseUrl : preset.baseUrl
      const normalizedProvider = provider === 'deepseek-official' ? 'deepseek' : provider
      return {
        provider: normalizedProvider,
        model,
        baseUrl,
        protocol: preset.protocol,
        ...(apiKey === undefined ? {} : { apiKey }),
      }
    }
    const apiKey = this.resolveSecret(`${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`)
    const baseUrl = this.resolveSecret('VLLM_BASE_URL') ?? 'http://127.0.0.1:8000/v1'
    return {
      provider,
      model,
      baseUrl,
      protocol: 'openai',
      ...(apiKey === undefined ? {} : { apiKey }),
    }
  }

  /** The provider as the lists of models know it, whichever of its names a route uses. */
  providerId(provider: string): string {
    const key = provider.trim().toLowerCase()
    return this.customProviders.has(key) ? key : findProviderPreset(key)?.id ?? key
  }

  /** What a provider said about its models, now or before the last start. It counts before the catalog. */
  knowModels(provider: string, models: readonly LiveModel[], at: number): DiscoveredModelsResult {
    const key = this.providerId(provider)
    this.forgetModels(key)
    for (const model of models) this.told.set(`${key}/${model.id.toLowerCase()}`, model)
    const result: DiscoveredModelsResult = { provider: key, source: 'live', fetchedAt: at, models: models.map(model => ({ ...enrichRawModelId(key, model.id), ...model })), told: models }
    this.liveModelsCache.set(key, result)
    return result
  }

  private forgetModels(key: string): void {
    this.liveModelsCache.delete(key)
    for (const name of this.told.keys()) if (name.startsWith(`${key}/`)) this.told.delete(name)
  }

  toldAbout(route: string): LiveModel | undefined {
    const { provider, model } = splitRoute(route)
    return this.told.get(`${this.providerId(provider)}/${model.toLowerCase()}`)
  }

  /** It gave no list. What it said before still counts, and only a provider that never answered shows the catalog. */
  private gaveNoList(key: string, catalog: readonly CatalogModelSpec[], error: string): DiscoveredModelsResult {
    const before = this.liveModelsCache.get(key)
    if (before?.source !== 'live') {
      const result: DiscoveredModelsResult = { provider: key, source: 'preset', fetchedAt: Date.now(), models: catalog, error }
      this.liveModelsCache.set(key, result)
      return result
    }
    this.liveModelsCache.set(key, { ...before, error })
    return { provider: key, source: 'preset', fetchedAt: Date.now(), models: before.models, error }
  }

  /** Fetch live `/models` list for a configured preset or custom provider, falling back to preset catalog specs. */
  async discoverProviderModels(
    providerId: string,
    options: { readonly force?: boolean; readonly fetchFn?: typeof fetch } = {},
  ): Promise<DiscoveredModelsResult> {
    const key = providerId.trim().toLowerCase()
    const cached = this.liveModelsCache.get(key)
    if (!options.force && cached !== undefined && Date.now() - cached.fetchedAt < 300_000) {
      return cached
    }
    const preset = findProviderPreset(key)
    const custom = this.customProviders.get(key)
    const fallbackModels: readonly CatalogModelSpec[] = custom !== undefined
      ? custom.models.map(id => enrichRawModelId(key, id))
      : (preset?.models ?? [])

    if (preset !== undefined && !preset.supportsLiveModels && custom === undefined) {
      const result: DiscoveredModelsResult = {
        provider: key,
        source: 'preset',
        fetchedAt: Date.now(),
        models: fallbackModels,
      }
      this.liveModelsCache.set(key, result)
      return result
    }

    const endpoint = await this.resolveEndpoint(`${key}/_list`)
    const protocol: ProviderProtocol = endpoint.protocol
      ?? (key === 'anthropic' ? 'anthropic' : (key === 'google' || key === 'google-ai-ultra' ? 'gemini' : 'openai'))
    const base = endpoint.baseUrl.replace(/\/+$/, '')
    const token = endpoint.apiKey
    const isLocal = preset?.keyOptional === true || !/^https:\/\//i.test(base)
    if (!token && !isLocal) {
      return this.gaveNoList(key, fallbackModels, 'Provider credentials not configured yet')
    }

    const fetchFn = options.fetchFn ?? fetch
    const headers: Record<string, string> = { ...endpoint.extraHeaders }
    let listUrl = `${base}/models`
    if (protocol === 'anthropic') {
      headers['anthropic-version'] = '2023-06-01'
      if (endpoint.apiKey) headers['x-api-key'] = endpoint.apiKey
      // Without a number it sends only the first twenty.
      listUrl = `${base.endsWith('/v1') ? base : `${base}/v1`}/models?limit=1000`
    } else if (protocol === 'gemini') {
      if (endpoint.apiKey) headers['x-goog-api-key'] = endpoint.apiKey
      listUrl = `${base}/v1beta/models?pageSize=1000`
    } else if (token) {
      headers.authorization = `Bearer ${token}`
    }

    try {
      const response = await fetchFn(listUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(6000),
      })
      if (!response.ok) {
        return this.gaveNoList(key, fallbackModels, `HTTP ${response.status}`)
      }
      const models = readLiveModels(await response.json())
      if (models.length === 0) return this.gaveNoList(key, fallbackModels, 'Empty live model list')
      const result = this.knowModels(key, models, Date.now())
      this.kernelRef?.emit<DiscoveredModelsResult>('llm:models', result)
      return result
    } catch (error) {
      return this.gaveNoList(key, fallbackModels, error instanceof Error ? error.message : String(error))
    }
  }

  /** Return complete serializable status list across all 29 presets and custom providers. */
  listProviderStatuses(): ProviderStatusView[] {
    const out: ProviderStatusView[] = PROVIDER_PRESETS.map((preset) => {
      const cached = this.liveModelsCache.get(preset.id)
      const envBaseUrl = preset.baseUrlEnv !== undefined ? this.resolveSecret(preset.baseUrlEnv)?.trim() : undefined
      return {
        id: preset.id,
        name: preset.name,
        shortName: preset.shortName,
        category: preset.category,
        protocol: preset.protocol,
        baseUrl: envBaseUrl && envBaseUrl.length > 0 ? envBaseUrl : preset.baseUrl,
        ...(preset.baseUrlEnv === undefined ? {} : { baseUrlEnv: preset.baseUrlEnv }),
        apiKeyEnvs: preset.apiKeyEnvs,
        configured: this.isProviderConfigured(preset.id),
        flatRatePlan: preset.flatRatePlan === true,
        keyOptional: preset.keyOptional === true,
        isCustom: false,
        supportsLiveModels: preset.supportsLiveModels,
        docsUrl: preset.docsUrl,
        ...(preset.keysUrl === undefined ? {} : { keysUrl: preset.keysUrl }),
        ...(preset.note === undefined ? {} : { note: preset.note }),
        ...(preset.regions === undefined ? {} : { regions: preset.regions }),
        source: cached?.source ?? 'preset',
        ...(cached === undefined ? {} : { fetchedAt: cached.fetchedAt }),
        ...(cached?.error === undefined ? {} : { lastError: cached.error }),
        models: cached?.models ?? preset.models,
      }
    })
    for (const custom of this.customProviders.values()) {
      const cached = this.liveModelsCache.get(custom.id)
      out.push({
        id: custom.id,
        name: custom.name,
        shortName: custom.name.slice(0, 14),
        category: 'own-address',
        protocol: custom.protocol,
        baseUrl: custom.baseUrl,
        apiKeyEnvs: custom.apiKeyEnv ? [custom.apiKeyEnv] : [],
        configured: this.isProviderConfigured(custom.id),
        flatRatePlan: custom.flatRatePlan === true,
        keyOptional: !custom.apiKeyEnv,
        isCustom: true,
        supportsLiveModels: true,
        source: cached?.source ?? 'preset',
        ...(cached === undefined ? {} : { fetchedAt: cached.fetchedAt }),
        ...(cached?.error === undefined ? {} : { lastError: cached.error }),
        models: cached?.models ?? custom.models.map(id => enrichRawModelId(custom.id, id)),
      })
    }
    return out
  }

  private async* callNativeDriver(
    endpoint: ResolvedEndpoint,
    req: LlmStreamRequest,
  ): AsyncGenerator<LlmStreamEvent, void> {
    if (endpoint.protocol === 'anthropic' || endpoint.provider === 'anthropic') {
      yield* streamAnthropic(endpoint, req)
      return
    }
    if (endpoint.protocol === 'gemini' || endpoint.provider === 'google' || endpoint.provider === 'google-ai-ultra') {
      yield* streamGemini(endpoint, req)
      return
    }
    yield* streamOpenAiCompatible(endpoint, req)
  }

  /** Whether a model sees pictures. One that isn't in the catalog gets the benefit of the doubt. */
  seesPictures(route: string): boolean {
    const { provider, model } = splitRoute(route)
    return this.toldAbout(route)?.vision ?? findCatalogModel(provider, model)?.vision ?? true
  }

  /** How much a model reads at once, in tokens. A model at home that nobody knows usually reads little. */
  contextWindow(route: string): number {
    const { provider, model } = splitRoute(route)
    return this.toldAbout(route)?.contextWindow ?? findCatalogModel(provider, model)?.contextWindow ?? (findProviderPreset(provider)?.keyOptional === true ? 32_768 : 128_000)
  }

  /** The name of the provider when it needs a key that isn't set. A server of the owner's own may work without one. */
  async missingKey(route: string, known?: ResolvedEndpoint): Promise<string | undefined> {
    const { provider } = splitRoute(route)
    const preset = findProviderPreset(provider)
    if (preset === undefined || preset.keyOptional === true || preset.apiKeyEnvs.length === 0 || this.customProviders.has(provider) || this.customDrivers.has(provider)) return undefined
    const endpoint = known ?? await this.resolveEndpoint(route)
    if (endpoint.apiKey !== undefined) return undefined
    const isOwnServer = endpoint.baseUrl.replace(/\/+$/, '') !== preset.baseUrl.replace(/\/+$/, '') || !endpoint.baseUrl.startsWith('https://')
    return isOwnServer ? undefined : preset.shortName
  }

  /** The last thing that went wrong with a provider, until it answers again. */
  problemOf(provider: string): (LlmProblem & { readonly at: number }) | undefined {
    return this.problems.get(provider.trim().toLowerCase())
  }

  /**
   * Ask a model for one short sentence, the way a real question goes. Only an answer shows that the key, the money on
   * the account and the model are all right.
   * @param options `apiKey` tries a key before it is saved.
   */
  async tryRoute(route: string, options: { readonly apiKey?: string, readonly words?: string, readonly patienceMs?: number, readonly signal?: AbortSignal } = {}): Promise<ModelTrial> {
    const { provider, model } = splitRoute(route)
    const startedAt = Date.now()
    let text = ''
    try {
      const stream = this.openDriverStream({
        route,
        messages: [{ role: 'user', content: options.words ?? 'Say in one short, friendly sentence that you are ready.' }],
        maxRetries: 0,
        patienceMs: options.patienceMs ?? 45_000,
        reasoningEffort: 'low',
        purpose: 'auxiliary',
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }, options.apiKey)
      for await (const event of stream) if (event.type === 'text-delta') text += event.delta
      if (text.trim() === '') throw new LlmAnswerError('empty', `${providerLabel(provider)} sent an empty answer.`)
      return { works: true, provider, model, text: text.trim().slice(0, 300), ms: Date.now() - startedAt }
    } catch (error) {
      if (options.signal?.aborted === true) throw error
      const problem = explainLlmProblem(error) ?? { kind: 'other' as const, words: error instanceof Error ? error.message.slice(0, 300) : String(error) }
      return { works: false, provider, model, problem, ms: Date.now() - startedAt }
    }
  }

  /** Remember what is wrong with a provider, so that the app can say it before the owner finds out. */
  private async* watchProblems(provider: string, stream: AsyncIterable<LlmStreamEvent>, isTrial: boolean): AsyncGenerator<LlmStreamEvent, void> {
    try {
      yield* stream
      if (!isTrial) this.problems.delete(provider)
    } catch (error) {
      const problem = explainLlmProblem(error)
      if (problem !== undefined && !isTrial) this.problems.set(provider, { ...problem, at: Date.now() })
      throw error
    }
  }

  /** @param triedKey a key that the owner just pasted. It isn't saved yet, so what happens with it says nothing about her. */
  private openDriverStream(req: LlmStreamRequest, triedKey?: string): AsyncGenerator<LlmStreamEvent, void> {
    return this.watchProblems(splitRoute(req.route).provider, this.runDriver(req, triedKey), triedKey !== undefined)
  }

  private async* runDriver(req: LlmStreamRequest, triedKey: string | undefined): AsyncGenerator<LlmStreamEvent, void> {
    const resolved = await this.resolveEndpoint(req.route)
    const endpoint: ResolvedEndpoint = triedKey === undefined ? resolved : { ...resolved, apiKey: triedKey }
    const custom = this.customDrivers.get(endpoint.provider)
    if (custom !== undefined) {
      yield* custom(endpoint, req)
      return
    }
    const missing = await this.missingKey(req.route, endpoint)
    if (missing !== undefined) throw new LlmAnswerError('no-key', 'She has no key for an AI model yet, so she can\'t think. Add one in Settings, under AI model.')
    const { model: requestedModel } = splitRoute(req.route)
    const aliased = this.verifiedModelAliases.get(`${endpoint.provider}/${requestedModel}`)
    const activeEndpoint: ResolvedEndpoint = aliased !== undefined ? { ...endpoint, model: aliased } : endpoint
    let yieldedAny = false
    try {
      for await (const ev of this.callNativeDriver(activeEndpoint, req)) {
        yieldedAny ||= ev.type !== 'tool-input-delta'
        yield ev
      }
    } catch (error) {
      if (
        !yieldedAny
        && !req.signal?.aborted
        && error instanceof LlmHttpError
        && (error.status === 400 || error.status === 404)
        && /model|not_found|does not exist|not exist/i.test(error.message)
      ) {
        const providerEnvKey = `${endpoint.provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_MODEL`
        const overrideVar = this.resolveSecret(providerEnvKey)
          ?? (endpoint.provider === 'google' ? this.resolveSecret('GEMINI_MODEL') : undefined)
        const fallbackModel = resolveLiveProductionModel(endpoint.provider, activeEndpoint.model, overrideVar)
        if (fallbackModel !== undefined) {
          this.verifiedModelAliases.set(`${endpoint.provider}/${requestedModel}`, fallbackModel)
          yield* this.callNativeDriver({ ...activeEndpoint, model: fallbackModel }, req)
          return
        }
      }
      throw error
    }
  }

  /**
   * Stream events through the kernel `'llm:stream'` waterfall (router billing, firewall, cooldowns),
   * with automatic pre-token failover to `fallbackRoute` if the primary provider fails before emitting.
   */
  async* stream(req: LlmStreamRequest): AsyncGenerator<LlmStreamEvent, void> {
    const invokeSingle = async (targetReq: LlmStreamRequest): Promise<AsyncIterable<LlmStreamEvent>> => {
      if (this.kernelRef === undefined) {
        return this.openDriverStream(this.seesPictures(targetReq.route) ? targetReq : withoutPictures(targetReq))
      }
      return this.kernelRef.runWaterfall<LlmStreamRequest, AsyncIterable<LlmStreamEvent>>(
        'llm:stream',
        targetReq,
        async finalReq => this.openDriverStream(this.seesPictures(finalReq.route) ? finalReq : withoutPictures(finalReq)),
      )
    }

    let emitted = false
    try {
      const iterable = await invokeSingle(req)
      for await (const event of iterable) {
        // Half a tool call is nothing that anybody has read, so another model may still take over.
        emitted ||= event.type !== 'tool-input-delta'
        yield event
      }
    } catch (error) {
      if (req.signal?.aborted) {
        throw error
      }
      const canFailover = !emitted && req.signal?.aborted !== true && req.fallbackRoute !== undefined && req.fallbackRoute !== req.route
      if (!canFailover || req.fallbackRoute === undefined) {
        throw error
      }
      const fallbackReq: LlmStreamRequest = {
        ...req,
        route: req.fallbackRoute,
      }
      const fallbackIterable = await invokeSingle(fallbackReq)
      for await (const event of fallbackIterable) {
        yield event
      }
    }
  }

  /** Convenience helper aggregating `stream(req)` into a complete turn output. */
  async complete(req: LlmStreamRequest): Promise<LlmTurnOutput> {
    let text = ''
    let thinking = ''
    const toolCalls: LlmToolCall[] = []
    let usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
    let stopReason = 'stop'
    let routeUsed = req.route
    for await (const event of this.stream(req)) {
      if (event.type === 'text-delta') text += event.delta
      else if (event.type === 'thinking-delta') thinking += event.delta
      else if (event.type === 'tool-call') toolCalls.push(event.call)
      else if (event.type === 'usage') usage = event.usage
      else if (event.type === 'done') {
        stopReason = event.stopReason
        routeUsed = event.routeUsed
      }
    }
    return { text, thinking, toolCalls, usage, stopReason, routeUsed }
  }
}

export function isQuotaOrRateError(error: unknown): boolean {
  if (error instanceof LlmHttpError && error.status === 429) return true
  const msg = error instanceof Error ? error.message : String(error)
  return /\b429\b|rate[_ -]?limit|quota|too many requests|resource_exhausted/i.test(msg)
}

/** Tell a model that can't see pictures that there was one. Sending it would make the provider refuse everything. */
function withoutPictures(req: LlmStreamRequest): LlmStreamRequest {
  if (!req.messages.some(message => message.attachments?.some(item => item.kind === 'image') === true)) return req
  return {
    ...req,
    messages: req.messages.map((message) => {
      const pictures = message.attachments?.filter(item => item.kind === 'image').length ?? 0
      if (pictures === 0) return message
      return {
        ...message,
        content: `${message.content}\n[${pictures === 1 ? 'A picture is' : `${pictures} pictures are`} attached, but this AI model can't see pictures. Say so if it matters, and don't guess what it shows.]`.trim(),
        attachments: message.attachments?.filter(item => item.kind !== 'image') ?? [],
      }
    }),
  }
}
