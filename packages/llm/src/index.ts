/**
 * @nyx-os/llm — unified multi-provider streaming gateway with dynamic endpoints,
 * kernel waterfall interception (router/budget/cooldowns), and pre-token failover.
 * @module @nyx-os/llm
 */

import { isDeepStrictEqual } from 'node:util'
import { BaseNyxService, NyxError, type SettingsStore, type CredentialsVault, type NyxToolSchema } from '@nyx-os/kernel'
import {
  PROVIDER_PRESETS,
  enrichRawModelId,
  findProviderPreset,
  findRelative,
  seesPictures,
  type CatalogModelSpec,
  type CustomProviderRecord,
  type DiscoveredModelsResult,
  type ProviderStatusView,
} from './catalog.ts'
import { inferenceAttempt, readInferencePolicy, InferenceBlocked } from './data-policy.ts'
export { readInferencePolicy, saveInferencePolicy, InferenceBlocked, type InferenceAttempt } from './data-policy.ts'
import { streamAnthropic } from './drivers/anthropic.ts'
import { streamGemini } from './drivers/gemini.ts'
import { streamOpenAiCompatible } from './drivers/openai.ts'
import { withOwnParts } from './drivers/provider-parts.ts'
import { versionedBase } from './drivers/request.ts'
import { streamResponses } from './drivers/responses.ts'
import { readLiveModels, type LiveModel } from './live-models.ts'
import { LlmAnswerError, explainLlmProblem, providerLabel, type LlmProblem } from './problems.ts'
import { profileOf, type ModelProfile } from './profile.ts'
import { movedTo } from './retry.ts'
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
  plainModelName,
  type CatalogModelSpec,
  type CustomProviderRecord,
  type DiscoveredModelsResult,
  type ProviderCategory,
  type ProviderPresetSpec,
  type ProviderRegionSpec,
  type ProviderStatusView,
  type SubscriptionAgentId,
} from './catalog.ts'
export { buildAnthropicPayload } from './drivers/anthropic.ts'
export {
  NyxToolCallStreamParser,
  PLAN_UNSET_ENV,
  buildCliSystemPrompt,
  createCliPlanDriver,
  formatMessagesForCli,
  type CliPlanDriverHandle,
  type CliPlanDriverOptions,
  type CliPlanInvocation,
  type CliPlanLauncher,
  type CliPlanProcess,
  type CliPlanVendor,
} from './drivers/cli-plan.ts'
export { sanitizeGeminiSchema } from './drivers/gemini.ts'
export { readArguments } from './drivers/request.ts'
export type { LiveModel } from './live-models.ts'
export { countText, profileOf, type ModelProfile } from './profile.ts'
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
  type ProviderParts,
  type ProviderProtocol,
  type ReasoningEffort,
  type ResolvedEndpoint,
} from './types.ts'

/**
 * How the provider itself writes the name of a model: `claude-opus-5.6` is `claude-opus-5-6` there. It is always the same
 * model. Another one in its place would answer worse or cost more, and the owner wouldn't know.
 */
function correctSpelling(provider: string, model: string): string | undefined {
  const letters = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const listed = findProviderPreset(provider)?.models.find(({ id }) => letters(id) === letters(model))?.id
  const spelled = listed ?? (provider === 'anthropic' ? model.replace(/(\d)\.(\d)/g, '$1-$2') : model)
  return spelled === model ? undefined : spelled
}

/** A real question carries tools, and some keys and models work only without them. This one does nothing. */
const HARMLESS_TOOL: NyxToolSchema = {
  name: 'note_nothing',
  description: 'Does nothing. It is only here for a test. Don\'t use it.',
  inputSchema: { type: 'object', properties: { note: { type: 'string', description: 'Any word.' } }, required: [] },
}

/** What came out of a real question to a model. */
export type ModelTrial =
  | { readonly works: true, readonly provider: string, readonly model: string, readonly text: string, readonly ms: number }
  | { readonly works: false, readonly provider: string, readonly model: string, readonly problem: LlmProblem, readonly ms: number }

export type DynamicEndpointResolver = (model: string) => Promise<ResolvedEndpoint | undefined> | ResolvedEndpoint | undefined
export type StreamDriver = (endpoint: ResolvedEndpoint, req: LlmStreamRequest) => AsyncGenerator<LlmStreamEvent, void>
/** Talks to the AI models via API keys or official subscription CLIs (Claude, Codex, Antigravity). */
export class NyxLlmService extends BaseNyxService {
  private routingRevision = 0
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

  /** Register a custom streaming driver for subscription CLIs, testing, or private protocols. */
  setDriver(provider: string, driver: StreamDriver): void {
    this.customDrivers.set(provider.trim().toLowerCase(), driver)
  }

  /** Unregister a previously registered custom streaming driver. */
  removeDriver(provider: string): void {
    this.customDrivers.delete(provider.trim().toLowerCase())
  }

  /** Return whether a custom streaming driver is registered for the provider. */
  hasDriver(provider: string): boolean {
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

  async resolveEndpoint(route: string, exactModel = false): Promise<ResolvedEndpoint> {
    const { provider, model: rawModel } = splitRoute(route)
    const model = exactModel ? rawModel : this.verifiedModelAliases.get(`${provider}/${rawModel}`) ?? rawModel
    const dynamic = this.endpointOverrides.get(provider)
    if (dynamic !== undefined) {
      const resolved = await dynamic(model)
      if (resolved !== undefined) return resolved
    }
    return this.configuredEndpoint(provider, model)
  }

  /** Invalidate decisions made before a change to the role matrix, including pending fallbacks. */
  invalidateRoutes(): void { this.routingRevision++ }

  /** Capture only in memory. A provider can change addresses or accounts without changing its ID.
   * Never resolve a dynamic endpoint again as a side effect of checking a retry. */
  guardRecipients(plan: Pick<LlmStreamRequest, 'route' | 'fallbackRoute' | 'purpose'>): () => boolean {
    const revision = this.routingRevision
    const saved = [...new Set([plan.route, plan.fallbackRoute ?? plan.route])].map(route => {
      const { provider, model } = splitRoute(route)
      const resolver = this.endpointOverrides.get(provider)
      const config = this.configuredEndpoint(provider, model)
      return () => resolver === this.endpointOverrides.get(provider) && isDeepStrictEqual(config, this.configuredEndpoint(provider, model))
    })
    return () => (plan.purpose === 'transcription' || revision === this.routingRevision) && saved.every(check => check())
  }

  private configuredEndpoint(provider: string, model: string): ResolvedEndpoint {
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

  /** Keep audio on Google. Prefer the owner's explicit Gemini selection, otherwise a listed lower-cost audio model. */
  geminiTranscriptionRoute(): string {
    const choice = this.resolveSecret('NYX_GEMINI_STT_MODEL')?.trim()
    const shared = this.resolveSecret('SOVEREIGN_STT_MODEL')?.trim()
    const wanted = choice || (shared && /^(?:google\/)?gemini-/.test(shared) ? shared : '')
    if (wanted) {
      const id = wanted.replace(/^google\//, '')
      if (!/^gemini-[a-zA-Z0-9._-]+$/.test(id)) throw new Error('Choose a Gemini model for Google transcription.')
      return `google/${id}`
    }
    // Both accept audio. Keep the established route when the provider gave no list.
    const lite = 'google/gemini-3.5-flash-lite'
    return this.toldAbout(lite) ? lite : 'google/gemini-3.8-flash'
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
    const isLocal = preset?.keyOptional === true || !/^https:\/\//i.test(endpoint.baseUrl)
    if (!endpoint.apiKey && !isLocal) return this.gaveNoList(key, fallbackModels, 'Provider credentials not configured yet')
    const { models, error } = await this.inspectModels(endpoint, options.fetchFn)
    if (error !== undefined) return this.gaveNoList(key, fallbackModels, error)
    const result = this.knowModels(key, models, Date.now())
    this.kernelRef?.emit<DiscoveredModelsResult>('llm:models', result)
    return result
  }

  /** Read a candidate's catalog without changing the active provider, cache or router. */
  async inspectModels(endpoint: ResolvedEndpoint, fetchFn = endpoint.fetchFn ?? fetch): Promise<{ models: LiveModel[], error?: string }> {
    const { provider: key, apiKey: token } = endpoint
    const protocol: ProviderProtocol = endpoint.protocol
      ?? (key === 'anthropic' ? 'anthropic' : (key === 'google' || key === 'google-ai-ultra' ? 'gemini' : 'openai'))
    const base = endpoint.baseUrl.replace(/\/+$/, '')
    const headers: Record<string, string> = { ...endpoint.extraHeaders }
    let listUrl = `${base}/models`
    if (protocol === 'anthropic') {
      headers['anthropic-version'] = '2023-06-01'
      if (endpoint.apiKey) headers['x-api-key'] = endpoint.apiKey
      // Without a number it sends only the first twenty.
      listUrl = `${versionedBase(base, 'v1')}/models?limit=1000`
    } else if (protocol === 'gemini') {
      if (endpoint.apiKey) headers['x-goog-api-key'] = endpoint.apiKey
      listUrl = `${versionedBase(base, 'v1beta')}/models?pageSize=1000`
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
        const elsewhere = movedTo(listUrl, response)
        const moved = elsewhere === undefined ? undefined : explainLlmProblem(new LlmHttpError(key, '', response.status, `moved to ${elsewhere}`))?.words
        return { models: [], error: moved ?? `HTTP ${response.status}` }
      }
      const models = readLiveModels(await response.json())
      return models.length === 0 ? { models, error: 'Empty live model list' } : { models }
    } catch (error) {
      return { models: [], error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Return complete serializable status list across all presets and custom providers. */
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
        ...(preset.subscriptionAgent === undefined ? {} : { subscriptionAgent: preset.subscriptionAgent }),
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
    const preset = findProviderPreset(endpoint.provider)
    if (preset?.id === 'openai' || preset?.id === 'xai') {
      try {
        yield* streamResponses(endpoint, req)
        return
      } catch (error) {
        // An address of the owner's own in its place may speak only the older way. It says so before the answer begins.
        const isElsewhere = !endpoint.baseUrl.startsWith(preset.baseUrl)
        if (req.maxBilledOutputTokens !== undefined || !isElsewhere || !(error instanceof LlmHttpError) || (error.status !== 404 && error.status !== 405)) throw error
      }
    }
    yield* streamOpenAiCompatible(endpoint, req)
  }

  /** Whether a model sees pictures. A new one is like its nearest relative, and a name that says nothing gets the benefit of the doubt. */
  seesPictures(route: string): boolean {
    const { provider, model } = splitRoute(route)
    return this.toldAbout(route)?.vision ?? seesPictures(provider, model) ?? true
  }

  /** How much a model reads at once, in tokens: what its provider says, or else what is known. One that nobody knows, at an address of the owner's own, usually reads little. */
  contextWindow(route: string): number {
    const { provider, model } = splitRoute(route)
    return this.toldAbout(route)?.contextWindow ?? findRelative(provider, model)?.contextWindow ?? (this.customProviders.has(provider) || findProviderPreset(provider)?.keyOptional === true ? 32_768 : 128_000)
  }

  /** How a model reads. */
  profile(route: string): ModelProfile { return profileOf(splitRoute(route).model, this.contextWindow(route)) }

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

  /** The last thing that went wrong with a route or its provider, until it answers again. A model that isn't offered says nothing about the others. */
  problemOf(route: string): (LlmProblem & { readonly at: number }) | undefined {
    return this.problems.get(route) ?? this.problems.get(splitRoute(route).provider)
  }

  /**
   * Ask a model for one short sentence, the way a real question goes. Only an answer shows that the key, the money on
   * the account and the model are all right, and that it takes a tool.
   * @param options `apiKey` tries a key before it is saved.
   */
  async tryRoute(route: string, options: { readonly endpoint?: ResolvedEndpoint, readonly effort?: LlmStreamRequest['reasoningEffort'], readonly apiKey?: string, readonly words?: string, readonly patienceMs?: number, readonly signal?: AbortSignal } = {}): Promise<ModelTrial> {
    const { provider, model } = splitRoute(route)
    const startedAt = Date.now()
    let text = ''
    try {
      const trial: LlmStreamRequest = {
        route,
        messages: [{ role: 'user', content: options.words ?? 'Say in one short, friendly sentence that you are ready.' }],
        tools: [HARMLESS_TOOL],
        maxTokens: 256,
        maxRetries: 0,
        patienceMs: options.patienceMs ?? 45_000,
        reasoningEffort: options.effort ?? (route === 'deepseek/deepseek-flash' ? 'max' : 'low'),
        purpose: 'auxiliary',
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }
      // Charge probes through the same ledger, but keep the endpoint and candidate key inside
      // this closure. A chat interceptor must not add history, tools or a system prompt to a trial.
      const { endpoint } = options
      if (endpoint !== undefined && (endpoint.provider !== provider || endpoint.model !== model)) throw new Error('The test destination changed.')
      const local = endpoint !== undefined && !endpoint.apiKey && !endpoint.extraHeaders
        && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(endpoint.baseUrl).hostname)
        && provider.startsWith('own-')
      const open = (limits: LlmStreamRequest): AsyncIterable<LlmStreamEvent> => {
        const request = limits.maxBilledOutputTokens === undefined ? trial : { ...trial, maxBilledOutputTokens: limits.maxBilledOutputTokens }
        if (endpoint === undefined) return this.openDriverStream(request, options.apiKey)
        const protectedEp = this.protectedEndpoint(endpoint, request)
        const custom = this.customDrivers.get(protectedEp.provider)
        if (custom !== undefined) {
          this.noteSubscriptionDispatch(protectedEp, request)
          return custom(protectedEp, request)
        }
        const preset = findProviderPreset(protectedEp.provider)
        if (preset?.subscriptionAgent !== undefined) {
          throw new LlmAnswerError('no-key', `${preset.shortName} isn't signed in. Sign in under Settings, Coding agents.`)
        }
        return this.callNativeDriver(protectedEp, request)
      }
      const stream = this.kernelRef === undefined ? open(trial)
        : await this.kernelRef.runWaterfall<LlmStreamRequest & { readonly local: boolean }, AsyncIterable<LlmStreamEvent>>('llm:trial', { ...trial, local }, async limits => open(limits))
      let hasCalled = false
      for await (const event of stream) {
        if (event.type === 'text-delta') text += event.delta
        else if (event.type === 'tool-call') hasCalled = true
      }
      // Some can't leave a tool alone. That is an answer too.
      if (hasCalled && text.trim() === '') text = 'I\'m ready.'
      if (text.trim() === '') throw new LlmAnswerError('empty', `${providerLabel(provider)} sent an empty answer.`)
      return { works: true, provider, model, text: text.trim().slice(0, 300), ms: Date.now() - startedAt }
    } catch (error) {
      if (options.signal?.aborted === true) throw error
      if (error instanceof NyxError && ['MODEL_BUDGET_EXCEEDED', 'MODEL_PRICE_UNKNOWN'].includes(error.code)) {
        return { works: false, provider, model, problem: { kind: 'budget', words: error.message }, ms: Date.now() - startedAt }
      }
      const problem = explainLlmProblem(error) ?? { kind: 'other' as const, words: error instanceof Error ? error.message.slice(0, 300) : String(error) }
      return { works: false, provider, model, problem, ms: Date.now() - startedAt }
    }
  }

  /** Remember what is wrong with a provider, so that the app can say it before the owner finds out. */
  private async* watchProblems(route: string, stream: AsyncIterable<LlmStreamEvent>, isTrial: boolean): AsyncGenerator<LlmStreamEvent, void> {
    const { provider } = splitRoute(route)
    try {
      yield* stream
      if (!isTrial) for (const key of [provider, route]) this.problems.delete(key)
    } catch (error) {
      const problem = explainLlmProblem(error)
      if (problem !== undefined && !isTrial) this.problems.set(problem.kind === 'no-model' || problem.kind === 'not-allowed' ? route : provider, { ...problem, at: Date.now() })
      throw error
    }
  }

  /** @param triedKey a key that the owner just pasted. It isn't saved yet, so what happens with it says nothing about her. */
  private openDriverStream(req: LlmStreamRequest, triedKey?: string): AsyncGenerator<LlmStreamEvent, void> {
    return this.watchProblems(req.route, this.runDriver(req, triedKey), triedKey !== undefined)
  }

  private noteSubscriptionDispatch(endpoint: ResolvedEndpoint, asked: LlmStreamRequest): void {
    if (findProviderPreset(endpoint.provider)?.subscriptionAgent === undefined) return
    const policy = readInferencePolicy(this.kernelRef?.get<SettingsStore>('settings'))
    const attempt = inferenceAttempt(policy, endpoint.baseUrl, asked)
    this.kernelRef?.emit('llm:attempt', attempt)
    if (asked.sessionId && attempt.origin) {
      this.kernelRef?.emit('llm:destination', { sessionId: asked.sessionId, origin: attempt.origin })
    }
  }

  private protectedEndpoint(resolved: ResolvedEndpoint, asked: LlmStreamRequest): ResolvedEndpoint {
    let dispatched = false
    const check = (url: string, send: boolean): void => {
      const policy = readInferencePolicy(this.kernelRef?.get<SettingsStore>('settings'))
      const attempt = inferenceAttempt(policy, url, asked)
      if (attempt.blocked || send) this.kernelRef?.emit('llm:attempt', attempt)
      if (attempt.blocked) throw new InferenceBlocked(!dispatched)
      if (send && asked.sessionId && attempt.origin) this.kernelRef?.emit('llm:destination', { sessionId: asked.sessionId, origin: attempt.origin })
    }
    // Check before dispatch to a driver, then re-evaluate at the actual URL for every retry.
    check(resolved.baseUrl, false)
    return { ...resolved, fetchFn: (input, init) => {
      check(input instanceof Request ? input.url : String(input), true)
      dispatched = true
      return (resolved.fetchFn ?? fetch)(input, init)
    } }
  }

  private async* runDriver(asked: LlmStreamRequest, triedKey: string | undefined): AsyncGenerator<LlmStreamEvent, void> {
    const resolved = await this.resolveEndpoint(asked.route, asked.exactModel || asked.maxBilledOutputTokens !== undefined || triedKey !== undefined)
    const endpoint = this.protectedEndpoint(triedKey === undefined ? resolved : { ...resolved, apiKey: triedKey }, asked)
    const req = { ...asked, messages: withOwnParts(asked.messages, endpoint) }
    const custom = this.customDrivers.get(endpoint.provider)
    if (custom !== undefined) {
      this.noteSubscriptionDispatch(endpoint, req)
      yield* custom(endpoint, req)
      return
    }
    const subPreset = findProviderPreset(endpoint.provider)
    if (subPreset?.subscriptionAgent !== undefined) {
      throw new LlmAnswerError('no-key', `${subPreset.shortName} isn't signed in. Sign in under Settings, Coding agents.`)
    }
    const missing = await this.missingKey(req.route, endpoint)
    if (missing !== undefined) throw new LlmAnswerError('no-key', 'No model API key is configured. Add one in Settings, under AI model.')
    const { model: requestedModel } = splitRoute(req.route)
    const aliased = !req.exactModel && req.maxBilledOutputTokens === undefined && triedKey === undefined ? this.verifiedModelAliases.get(`${endpoint.provider}/${requestedModel}`) : undefined
    const activeEndpoint: ResolvedEndpoint = aliased !== undefined ? { ...endpoint, model: aliased } : endpoint
    let yieldedAny = false
    try {
      for await (const ev of this.callNativeDriver(activeEndpoint, req)) {
        yieldedAny ||= ev.type !== 'tool-input-delta'
        yield ev
      }
    } catch (error) {
      if (
        !yieldedAny && !req.exactModel
        && req.maxBilledOutputTokens === undefined
        && triedKey === undefined
        && !req.signal?.aborted
        && error instanceof LlmHttpError
        && (error.status === 400 || error.status === 404)
        && /model|not_found|does not exist|not exist/i.test(error.message)
      ) {
        const spelled = correctSpelling(endpoint.provider, activeEndpoint.model)
        if (spelled !== undefined) {
          this.verifiedModelAliases.set(`${endpoint.provider}/${requestedModel}`, spelled)
          yield* this.callNativeDriver({ ...activeEndpoint, model: spelled }, req)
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
    const current = this.guardRecipients(req)
    const invokeSingle = async (target: LlmStreamRequest): Promise<AsyncIterable<LlmStreamEvent>> => {
      const targetReq = { ...target, mayDispatch: () => current() && target.mayDispatch?.() !== false }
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
      if (error instanceof InferenceBlocked) throw error
      if (error instanceof NyxError && ['MODEL_BUDGET_EXCEEDED', 'GOAL_BUDGET_EXCEEDED', 'MODEL_PRICE_UNKNOWN'].includes(error.code)) throw error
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
    sourceKinds: [...(req.sourceKinds ?? []), 'image'],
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
