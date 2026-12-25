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
import { OAuthSubscriptionBridge } from './oauth.ts'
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
  OAuthSubscriptionBridge,
  type CopilotDevicePollResult,
  type CopilotDeviceStartResult,
} from './oauth.ts'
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
export type AudioTranscriber = (input: {
  readonly dataBase64: string
  readonly mimeType: string
  readonly language?: string
  readonly signal?: AbortSignal
}) => Promise<{ text: string; provider: string }>
export type SpeechSynthesizer = (input: {
  readonly text: string
  readonly voice?: string
  readonly signal?: AbortSignal
}) => Promise<{ mimeType: string; dataBase64: string; provider: string }>

/** Credentials that come from signing in to a personal plan instead of from an API key. */
const PLAN_SIGN_IN_SECRET = /^(?:[A-Z0-9_]+_OAUTH_TOKEN|GOOGLE_OAUTH_ACCESS_TOKEN|GITHUB_COPILOT_TOKEN|COPILOT_GITHUB_TOKEN)$/

export interface NyxLlmOptions {
  /** Let models use credentials from a personal plan sign-in. When false, only API keys count. Default true. */
  readonly allowPlanSignIn?: boolean
}

/** Sovereign LLM service managing native protocol drivers, 29 Magpie-aligned presets, live discovery, and waterfall hooks. */
export class NyxLlmService extends BaseNyxService {
  readonly oauth = new OAuthSubscriptionBridge()
  private readonly endpointOverrides = new Map<string, DynamicEndpointResolver>()
  private readonly customDrivers = new Map<string, StreamDriver>()
  private readonly customProviders = new Map<string, CustomProviderRecord>()
  private readonly liveModelsCache = new Map<string, DiscoveredModelsResult>()
  private readonly verifiedModelAliases = new Map<string, string>()
  private readonly problems = new Map<string, LlmProblem & { readonly at: number }>()
  private audioTranscriber: AudioTranscriber | undefined
  private speechSynthesizer: SpeechSynthesizer | undefined

  private planSignInAllowed: boolean

  /** False when models may only use API keys. */
  get allowPlanSignIn(): boolean {
    return this.planSignInAllowed
  }

  setAllowPlanSignIn(allowed: boolean): void {
    this.planSignInAllowed = allowed
  }

  constructor(options: NyxLlmOptions = {}) {
    super('llm')
    this.planSignInAllowed = options.allowPlanSignIn ?? true
  }

  /** Register a dynamic endpoint resolver (used by Mesh/Router for tunneled home PC GPU). */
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
    this.customProviders.set(id, { ...record, id })
  }

  removeCustomProvider(id: string): boolean {
    const key = id.trim().toLowerCase()
    this.liveModelsCache.delete(key)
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
      // A computer at home needs its address. The settings of every server name a key for it, also where there is none.
      if (preset.id === 'pc-gpu' && preset.baseUrlEnv !== undefined) return Boolean(this.resolveSecret(preset.baseUrlEnv)?.trim())
      if (this.firstConfiguredSecret(preset.oauthTokenEnvs) !== undefined) return true
      if (this.firstConfiguredSecret(preset.apiKeyEnvs) !== undefined) return true
      if (preset.keyOptional === true && preset.baseUrlEnv !== undefined) {
        return Boolean(this.resolveSecret(preset.baseUrlEnv)?.trim())
      }
      return false
    }
    return Boolean(this.resolveSecret(`${p.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`))
  }

  /** Register a custom STT transcriber override (for testing or local Whisper daemon). */
  setAudioTranscriber(fn: AudioTranscriber | undefined): void {
    this.audioTranscriber = fn
  }

  /** Register a custom TTS synthesizer override (for testing or local Kokoro/Piper daemon). */
  setSpeechSynthesizer(fn: SpeechSynthesizer | undefined): void {
    this.speechSynthesizer = fn
  }

  private resolveSecret(key: string): string | undefined {
    if (!this.allowPlanSignIn && PLAN_SIGN_IN_SECRET.test(key)) return undefined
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
      const oauthToken = this.firstConfiguredSecret(preset.oauthTokenEnvs)
      const apiKey = this.firstConfiguredSecret(preset.apiKeyEnvs) ?? preset.defaultApiKey
      const envBaseUrl = preset.baseUrlEnv !== undefined ? this.resolveSecret(preset.baseUrlEnv)?.trim() : undefined
      const baseUrl = envBaseUrl && envBaseUrl.length > 0 ? envBaseUrl : preset.baseUrl
      const normalizedProvider = provider === 'deepseek-official' ? 'deepseek' : provider
      return {
        provider: normalizedProvider,
        model,
        baseUrl,
        protocol: preset.protocol,
        ...(oauthToken === undefined ? {} : { oauthToken }),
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
    const token = endpoint.oauthToken ?? endpoint.apiKey
    const isLocal = key === 'pc-gpu' || key === 'ollama' || key === 'lmstudio' || key === 'magpie' || !/^https:\/\//i.test(base)
    if (!token && !isLocal) {
      const res: DiscoveredModelsResult = {
        provider: key,
        source: 'preset',
        fetchedAt: Date.now(),
        models: fallbackModels,
        error: 'Provider credentials not configured yet',
      }
      this.liveModelsCache.set(key, res)
      return res
    }

    const fetchFn = options.fetchFn ?? fetch
    const headers: Record<string, string> = { ...endpoint.extraHeaders }
    let listUrl = `${base}/models`
    if (protocol === 'anthropic') {
      headers['anthropic-version'] = '2023-06-01'
      if (endpoint.oauthToken) headers.authorization = `Bearer ${endpoint.oauthToken}`
      else if (endpoint.apiKey) headers['x-api-key'] = endpoint.apiKey
      listUrl = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
    } else if (protocol === 'gemini') {
      if (endpoint.oauthToken) headers.authorization = `Bearer ${endpoint.oauthToken}`
      else if (endpoint.apiKey) headers['x-goog-api-key'] = endpoint.apiKey
      listUrl = `${base}/v1beta/models`
    } else if (token) {
      headers.authorization = `Bearer ${token}`
    }

    try {
      const response = await fetchFn(listUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(6000),
      })
      if (!response.ok) {
        const msg = `HTTP ${response.status}`
        const res: DiscoveredModelsResult = {
          provider: key,
          source: 'preset',
          fetchedAt: Date.now(),
          models: fallbackModels,
          error: msg,
        }
        this.liveModelsCache.set(key, res)
        return res
      }
      const body = await response.json() as {
        data?: { id?: string; display_name?: string; name?: string }[]
        models?: { name?: string; displayName?: string }[]
      }
      const discovered: CatalogModelSpec[] = []
      const seen = new Set<string>()
      if (Array.isArray(body.data)) {
        for (const item of body.data) {
          const id = typeof item.id === 'string' ? item.id.trim() : ''
          if (!id || seen.has(id)) continue
          seen.add(id)
          const label = typeof item.display_name === 'string'
            ? item.display_name
            : (typeof item.name === 'string' ? item.name : undefined)
          discovered.push(enrichRawModelId(key, id, label))
        }
      } else if (Array.isArray(body.models)) {
        for (const item of body.models) {
          const rawName = typeof item.name === 'string' ? item.name.trim() : ''
          const id = rawName.startsWith('models/') ? rawName.slice('models/'.length) : rawName
          if (!id || seen.has(id)) continue
          seen.add(id)
          discovered.push(enrichRawModelId(key, id, typeof item.displayName === 'string' ? item.displayName : undefined))
        }
      }
      const result: DiscoveredModelsResult = discovered.length > 0
        ? { provider: key, source: 'live', fetchedAt: Date.now(), models: discovered }
        : { provider: key, source: 'preset', fetchedAt: Date.now(), models: fallbackModels, error: 'Empty live model list' }
      this.liveModelsCache.set(key, result)
      return result
    } catch (error) {
      const result: DiscoveredModelsResult = {
        provider: key,
        source: 'preset',
        fetchedAt: Date.now(),
        models: fallbackModels,
        error: error instanceof Error ? error.message : String(error),
      }
      this.liveModelsCache.set(key, result)
      return result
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
        ...(preset.oauthTokenEnvs === undefined ? {} : { oauthTokenEnvs: preset.oauthTokenEnvs }),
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
        category: 'cloud-relay',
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
    return findCatalogModel(provider, model)?.vision ?? true
  }

  /** How much a model reads at once, in tokens. A model at home that nobody knows usually reads little. */
  contextWindow(route: string): number {
    const { provider, model } = splitRoute(route)
    return findCatalogModel(provider, model)?.contextWindow ?? (provider === 'pc-gpu' ? 32_768 : 128_000)
  }

  /** The name of the provider when it needs a key that isn't set. A server of the owner's own may work without one. */
  async missingKey(route: string, known?: ResolvedEndpoint): Promise<string | undefined> {
    const { provider } = splitRoute(route)
    const preset = findProviderPreset(provider)
    if (preset === undefined || preset.keyOptional === true || preset.apiKeyEnvs.length === 0 || this.customProviders.has(provider) || this.customDrivers.has(provider)) return undefined
    const endpoint = known ?? await this.resolveEndpoint(route)
    if (endpoint.oauthToken !== undefined || endpoint.apiKey !== undefined) return undefined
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
    const { provider: rawProvider } = splitRoute(req.route)
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    if (this.allowPlanSignIn) await this.oauth.ensureFreshToken(rawProvider, vault).catch(() => false)
    const { oauthToken, ...rest } = await this.resolveEndpoint(req.route)
    const endpoint: ResolvedEndpoint = triedKey !== undefined ? { ...rest, apiKey: triedKey } : { ...rest, ...(oauthToken === undefined ? {} : { oauthToken }) }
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
  /**
   * Transcribe audio via custom hook, OpenAI/PC-GPU Whisper `/audio/transcriptions`,
   * or Gemini multimodal fallback.
   */
  /** Whether something is set up that turns speech into text. */
  canTranscribe(): boolean {
    return this.audioTranscriber !== undefined
      || ['SOVEREIGN_PC_STT_URL', 'OPENAI_API_KEY', 'OPENAI_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'].some(name => this.resolveSecret(name) !== undefined)
  }

  /** Whether the server can make a voice. Without one, each device uses its own. */
  canSpeak(): boolean {
    return this.speechSynthesizer !== undefined
      || ['SOVEREIGN_TTS_URL', 'OPENAI_API_KEY', 'OPENAI_OAUTH_TOKEN'].some(name => this.resolveSecret(name) !== undefined)
  }

  async transcribeAudio(input: {
    readonly dataBase64: string
    readonly mimeType: string
    readonly language?: string
    readonly signal?: AbortSignal
  }): Promise<{ text: string; provider: string }> {
    if (this.audioTranscriber !== undefined) {
      return this.audioTranscriber(input)
    }
    const pcSttUrl = this.resolveSecret('SOVEREIGN_PC_STT_URL')
    const openaiToken = this.resolveSecret('OPENAI_OAUTH_TOKEN') ?? this.resolveSecret('OPENAI_API_KEY')
    const sttBase = pcSttUrl ?? (openaiToken !== undefined ? (this.resolveSecret('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1') : undefined)
    if (sttBase !== undefined) {
      const form = new FormData()
      const ext = ['webm', 'ogg', 'wav', 'mp4'].find(kind => input.mimeType.includes(kind)) ?? 'mp3'
      const bytes = Buffer.from(input.dataBase64, 'base64')
      form.append('file', new Blob([bytes], { type: input.mimeType }), `voice.${ext}`)
      form.append('model', this.resolveSecret('SOVEREIGN_STT_MODEL') ?? 'gpt-4o-mini-transcribe')
      if (input.language !== undefined && input.language.length > 0) {
        form.append('language', input.language)
      }
      const headers: Record<string, string> = {}
      // The owner's own speech server never gets the OpenAI key.
      const auth = pcSttUrl !== undefined ? this.resolveSecret('SOVEREIGN_PC_LLM_API_KEY') : openaiToken
      if (auth !== undefined && auth.length > 0) headers.authorization = `Bearer ${auth}`
      const url = `${sttBase.replace(/\/+$/, '')}/audio/transcriptions`
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: form,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      if (!res.ok) {
        const err = await res.text().catch(() => '')
        throw new LlmHttpError('stt', 'transcribe', res.status, err)
      }
      const json = await res.json() as { text?: string }
      return { text: (json.text ?? '').trim(), provider: pcSttUrl !== undefined ? 'pc-stt' : 'openai-stt' }
    }
    const gemKey = this.resolveSecret('GOOGLE_OAUTH_ACCESS_TOKEN')
      ?? this.resolveSecret('GEMINI_API_KEY')
      ?? this.resolveSecret('GOOGLE_API_KEY')
    if (gemKey !== undefined) {
      const out = await this.complete({
        route: 'google/gemini-3.8-flash',
        messages: [{
          role: 'user',
          content: 'Transcribe this audio verbatim. Output only the spoken words.',
          attachments: [{ kind: 'audio', mimeType: input.mimeType, dataBase64: input.dataBase64 }],
        }],
        purpose: 'auxiliary',
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      return { text: out.text.trim(), provider: 'gemini-audio' }
    }
    throw new LlmHttpError('stt', 'transcribe', 401, 'No STT endpoint configured (SOVEREIGN_PC_STT_URL, OPENAI_API_KEY, or GEMINI_API_KEY).')
  }

  /**
   * Synthesize spoken reply audio via custom hook, local PC TTS (`SOVEREIGN_TTS_URL`),
   * or OpenAI `/v1/audio/speech`.
   */
  async synthesizeSpeech(input: {
    readonly text: string
    readonly voice?: string
    readonly signal?: AbortSignal
  }): Promise<{ mimeType: string; dataBase64: string; provider: string }> {
    if (this.speechSynthesizer !== undefined) {
      return this.speechSynthesizer(input)
    }
    const customTtsUrl = this.resolveSecret('SOVEREIGN_TTS_URL')
    const openaiToken = this.resolveSecret('OPENAI_OAUTH_TOKEN') ?? this.resolveSecret('OPENAI_API_KEY')
    const ttsBase = customTtsUrl ?? (openaiToken !== undefined ? (this.resolveSecret('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1') : undefined)
    if (ttsBase === undefined) {
      throw new LlmHttpError('tts', 'speech', 401, 'No TTS endpoint configured (SOVEREIGN_TTS_URL or OPENAI_API_KEY).')
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    const auth = customTtsUrl !== undefined ? this.resolveSecret('SOVEREIGN_PC_LLM_API_KEY') : openaiToken
    if (auth !== undefined && auth.length > 0) headers.authorization = `Bearer ${auth}`
    const url = `${ttsBase.replace(/\/+$/, '')}/audio/speech`
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.resolveSecret('SOVEREIGN_TTS_MODEL') ?? 'gpt-4o-mini-tts',
        voice: input.voice ?? 'nova',
        input: input.text.slice(0, 4000),
      }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (!res.ok) {
      const err = await res.text().catch(() => '')
      throw new LlmHttpError('tts', 'speech', res.status, err)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    return {
      mimeType: res.headers.get('content-type') ?? 'audio/mpeg',
      dataBase64: buf.toString('base64'),
      provider: customTtsUrl !== undefined ? 'custom-tts' : 'openai-tts',
    }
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
