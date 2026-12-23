/**
 * @nyx-os/llm — unified multi-provider streaming gateway with dynamic endpoints,
 * kernel waterfall interception (router/budget/cooldowns), and pre-token failover.
 * @module @nyx-os/llm
 */

import { BaseNyxService, type CredentialsVault } from '@nyx-os/kernel'
import { streamAnthropic } from './drivers/anthropic.ts'
import { streamGemini } from './drivers/gemini.ts'
import { streamOpenAiCompatible } from './drivers/openai.ts'
import {
  LlmHttpError,
  splitRoute,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type LlmToolCall,
  type LlmTurnOutput,
  type LlmUsage,
  type ResolvedEndpoint,
} from './types.ts'

export { buildAnthropicPayload } from './drivers/anthropic.ts'
export { sanitizeGeminiSchema } from './drivers/gemini.ts'
export { RETRYABLE_HTTP_STATUSES, fetchWithRetry } from './retry.ts'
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
    candidate = 'deepseek-chat'
  } else if (p === 'anthropic') {
    candidate = /haiku/i.test(requestedModel) ? 'claude-3-5-haiku-latest' : 'claude-sonnet-4-20250514'
  } else if (p === 'openai' || p === 'openai-codex') {
    candidate = /mini|luna|terra|fast/i.test(requestedModel) ? 'gpt-4.1-mini' : 'gpt-4.1'
  } else if (p === 'google' || p === 'google-ai-ultra') {
    candidate = /flash/i.test(requestedModel) ? 'gemini-2.5-flash' : 'gemini-2.5-pro'
  } else if (p === 'xai') {
    candidate = /mini|fast|4\.6/i.test(requestedModel) ? 'grok-3-mini' : 'grok-3'
  }
  return candidate !== undefined && candidate !== requestedModel ? candidate : undefined
}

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

/** Sovereign LLM service managing native protocol drivers and kernel waterfall hooks. */
export class NyxLlmService extends BaseNyxService {
  private readonly endpointOverrides = new Map<string, DynamicEndpointResolver>()
  private readonly customDrivers = new Map<string, StreamDriver>()
  private readonly verifiedModelAliases = new Map<string, string>()
  private audioTranscriber: AudioTranscriber | undefined
  private speechSynthesizer: SpeechSynthesizer | undefined

  constructor() {
    super('llm')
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

  /** Return true when the given provider has a custom driver or configured Vault/env credential. */
  isProviderConfigured(provider: string): boolean {
    const p = provider.trim().toLowerCase()
    if (this.customDrivers.has(p)) return true
    switch (p) {
      case 'anthropic':
        return Boolean(this.resolveSecret('ANTHROPIC_OAUTH_TOKEN') || this.resolveSecret('ANTHROPIC_API_KEY'))
      case 'google':
      case 'google-ai-ultra':
        return Boolean(
          this.resolveSecret('GOOGLE_OAUTH_ACCESS_TOKEN')
          || this.resolveSecret('GEMINI_API_KEY')
          || this.resolveSecret('GOOGLE_API_KEY'),
        )
      case 'openai':
      case 'openai-codex':
        return Boolean(this.resolveSecret('OPENAI_OAUTH_TOKEN') || this.resolveSecret('OPENAI_API_KEY'))
      case 'xai':
        return Boolean(this.resolveSecret('XAI_OAUTH_TOKEN') || this.resolveSecret('XAI_API_KEY'))
      case 'deepseek':
      case 'deepseek-official':
        return Boolean(this.resolveSecret('DEEPSEEK_API_KEY'))
      case 'openrouter':
        return Boolean(this.resolveSecret('OPENROUTER_API_KEY'))
      case 'kimi':
        return Boolean(this.resolveSecret('KIMI_API_KEY'))
      case 'zai':
        return Boolean(this.resolveSecret('ZAI_API_KEY'))
      case 'pc-gpu':
        return Boolean(this.resolveSecret('SOVEREIGN_PC_LLM_URL'))
      default:
        return Boolean(this.resolveSecret(`${p.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`))
    }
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
    switch (provider) {
      case 'anthropic': {
        const oauthToken = this.resolveSecret('ANTHROPIC_OAUTH_TOKEN')
        const apiKey = this.resolveSecret('ANTHROPIC_API_KEY')
        return {
          provider,
          model,
          baseUrl: this.resolveSecret('ANTHROPIC_BASE_URL') ?? 'https://api.anthropic.com',
          ...(oauthToken === undefined ? {} : { oauthToken }),
          ...(apiKey === undefined ? {} : { apiKey }),
        }
      }
      case 'google':
      case 'google-ai-ultra': {
        const oauthToken = this.resolveSecret('GOOGLE_OAUTH_ACCESS_TOKEN')
        const apiKey = this.resolveSecret('GEMINI_API_KEY') ?? this.resolveSecret('GOOGLE_API_KEY')
        return {
          provider,
          model,
          baseUrl: this.resolveSecret('GEMINI_BASE_URL') ?? 'https://generativelanguage.googleapis.com',
          ...(oauthToken === undefined ? {} : { oauthToken }),
          ...(apiKey === undefined ? {} : { apiKey }),
        }
      }
      case 'openai':
      case 'openai-codex': {
        const oauthToken = this.resolveSecret('OPENAI_OAUTH_TOKEN')
        const apiKey = this.resolveSecret('OPENAI_API_KEY')
        return {
          provider,
          model,
          baseUrl: this.resolveSecret('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1',
          ...(oauthToken === undefined ? {} : { oauthToken }),
          ...(apiKey === undefined ? {} : { apiKey }),
        }
      }
      case 'xai': {
        const oauthToken = this.resolveSecret('XAI_OAUTH_TOKEN')
        const apiKey = this.resolveSecret('XAI_API_KEY')
        return {
          provider,
          model,
          baseUrl: this.resolveSecret('XAI_BASE_URL') ?? 'https://api.x.ai/v1',
          ...(oauthToken === undefined ? {} : { oauthToken }),
          ...(apiKey === undefined ? {} : { apiKey }),
        }
      }
      case 'deepseek':
      case 'deepseek-official': {
        const apiKey = this.resolveSecret('DEEPSEEK_API_KEY')
        return {
          provider: 'deepseek',
          model,
          baseUrl: this.resolveSecret('DEEPSEEK_BASE_URL') ?? 'https://api.deepseek.com/v1',
          ...(apiKey === undefined ? {} : { apiKey }),
        }
      }
      case 'pc-gpu': {
        const apiKey = this.resolveSecret('SOVEREIGN_PC_LLM_API_KEY') ?? 'local-pc'
        const baseUrl = this.resolveSecret('SOVEREIGN_PC_LLM_URL') ?? 'http://127.0.0.1:21434/v1'
        return { provider, model, baseUrl, apiKey }
      }
      case 'openrouter': {
        const apiKey = this.resolveSecret('OPENROUTER_API_KEY')
        return {
          provider,
          model,
          baseUrl: 'https://openrouter.ai/api/v1',
          ...(apiKey === undefined ? {} : { apiKey }),
        }
      }
      case 'kimi': {
        const apiKey = this.resolveSecret('KIMI_API_KEY')
        return {
          provider,
          model,
          baseUrl: this.resolveSecret('KIMI_BASE_URL') ?? 'https://api.moonshot.cn/v1',
          ...(apiKey === undefined ? {} : { apiKey }),
        }
      }
      case 'zai': {
        const apiKey = this.resolveSecret('ZAI_API_KEY')
        return {
          provider,
          model,
          baseUrl: this.resolveSecret('ZAI_BASE_URL') ?? 'https://open.bigmodel.cn/api/paas/v4',
          ...(apiKey === undefined ? {} : { apiKey }),
        }
      }
      default: {
        const apiKey = this.resolveSecret(`${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`)
        const baseUrl = this.resolveSecret('VLLM_BASE_URL') ?? 'http://127.0.0.1:8000/v1'
        return {
          provider,
          model,
          baseUrl,
          ...(apiKey === undefined ? {} : { apiKey }),
        }
      }
    }
  }

  private async* callNativeDriver(
    endpoint: ResolvedEndpoint,
    req: LlmStreamRequest,
  ): AsyncGenerator<LlmStreamEvent, void> {
    if (endpoint.provider === 'anthropic') {
      yield* streamAnthropic(endpoint, req)
      return
    }
    if (endpoint.provider === 'google' || endpoint.provider === 'google-ai-ultra') {
      yield* streamGemini(endpoint, req)
      return
    }
    yield* streamOpenAiCompatible(endpoint, req)
  }

  private async* openDriverStream(req: LlmStreamRequest): AsyncGenerator<LlmStreamEvent, void> {
    const endpoint = await this.resolveEndpoint(req.route)
    const custom = this.customDrivers.get(endpoint.provider)
    if (custom !== undefined) {
      yield* custom(endpoint, req)
      return
    }
    const { model: requestedModel } = splitRoute(req.route)
    const aliased = this.verifiedModelAliases.get(`${endpoint.provider}/${requestedModel}`)
    const activeEndpoint: ResolvedEndpoint = aliased !== undefined ? { ...endpoint, model: aliased } : endpoint
    let yieldedAny = false
    try {
      for await (const ev of this.callNativeDriver(activeEndpoint, req)) {
        yieldedAny = true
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
        return this.openDriverStream(targetReq)
      }
      return this.kernelRef.runWaterfall<LlmStreamRequest, AsyncIterable<LlmStreamEvent>>(
        'llm:stream',
        targetReq,
        async finalReq => this.openDriverStream(finalReq),
      )
    }

    let emitted = false
    try {
      const iterable = await invokeSingle(req)
      for await (const event of iterable) {
        emitted = true
        yield event
      }
    } catch (error) {
      if (req.signal?.aborted) {
        throw error
      }
      const canFailover = !emitted && req.fallbackRoute !== undefined && req.fallbackRoute !== req.route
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
      const ext = input.mimeType.includes('ogg') ? 'ogg' : (input.mimeType.includes('wav') ? 'wav' : 'mp3')
      const bytes = Buffer.from(input.dataBase64, 'base64')
      form.append('file', new Blob([bytes], { type: input.mimeType }), `voice.${ext}`)
      form.append('model', this.resolveSecret('SOVEREIGN_STT_MODEL') ?? 'gpt-4o-mini-transcribe')
      if (input.language !== undefined && input.language.length > 0) {
        form.append('language', input.language)
      }
      const headers: Record<string, string> = {}
      const auth = pcSttUrl !== undefined
        ? (this.resolveSecret('SOVEREIGN_PC_LLM_API_KEY') ?? openaiToken)
        : openaiToken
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
        route: 'google/gemini-3-flash',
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
    const auth = customTtsUrl !== undefined
      ? (this.resolveSecret('SOVEREIGN_PC_LLM_API_KEY') ?? openaiToken)
      : openaiToken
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
