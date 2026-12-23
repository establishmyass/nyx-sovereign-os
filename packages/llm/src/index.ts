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

export {
  LlmHttpError,
  splitRoute,
  type LlmMessage,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type LlmToolCall,
  type LlmTurnOutput,
  type LlmUsage,
  type ResolvedEndpoint,
} from './types.ts'

export type DynamicEndpointResolver = (model: string) => Promise<ResolvedEndpoint | undefined> | ResolvedEndpoint | undefined
export type StreamDriver = (endpoint: ResolvedEndpoint, req: LlmStreamRequest) => AsyncGenerator<LlmStreamEvent, void>

/** Sovereign LLM service managing native protocol drivers and kernel waterfall hooks. */
export class NyxLlmService extends BaseNyxService {
  private readonly endpointOverrides = new Map<string, DynamicEndpointResolver>()
  private readonly customDrivers = new Map<string, StreamDriver>()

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

  private resolveSecret(key: string): string | undefined {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    return vault !== undefined ? vault.resolve(key) : process.env[key]
  }

  async resolveEndpoint(route: string): Promise<ResolvedEndpoint> {
    const { provider, model } = splitRoute(route)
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

  private async* openDriverStream(req: LlmStreamRequest): AsyncGenerator<LlmStreamEvent, void> {
    const endpoint = await this.resolveEndpoint(req.route)
    const custom = this.customDrivers.get(endpoint.provider)
    if (custom !== undefined) {
      yield* custom(endpoint, req)
      return
    }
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
}

export function isQuotaOrRateError(error: unknown): boolean {
  if (error instanceof LlmHttpError && error.status === 429) return true
  const msg = error instanceof Error ? error.message : String(error)
  return /\b429\b|rate[_ -]?limit|quota|too many requests|resource_exhausted/i.test(msg)
}
