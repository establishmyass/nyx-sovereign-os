/**
 * Unified LLM streaming types for @nyx-os/llm.
 * @module @nyx-os/llm/types
 */

import type { NyxToolSchema } from '@nyx-os/kernel'

export interface LlmToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: Record<string, unknown>
  /** Set when the model sent arguments that could not be read. Such a call must not run. */
  readonly argumentsError?: string
}

export type LlmAttachment =
  | { readonly kind: 'image'; readonly mimeType: string; readonly dataBase64: string; readonly label?: string }
  | { readonly kind: 'audio'; readonly mimeType: string; readonly dataBase64: string; readonly transcript?: string }
  | { readonly kind: 'document'; readonly mimeType: string; readonly dataBase64?: string; readonly text?: string; readonly filename?: string }

/**
 * What a provider sealed in an answer for itself, such as its reasoning or a signature, and wants back unchanged while
 * the turn goes on. Only the model that wrote it can read it: it isn't for the app, the search or another provider.
 */
export interface ProviderParts {
  /** The route that wrote it. */
  readonly route: string
  /** The answer in its order. */
  readonly order: readonly AnswerPart[]
}

/** So many characters of the text, or a call by its id, each with what the provider hung on it. Alone, `own` is a block that only the provider can read. */
export interface AnswerPart {
  readonly text?: number
  readonly call?: string
  readonly own?: Readonly<Record<string, unknown>>
}

export interface LlmMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly attachments?: readonly LlmAttachment[]
  readonly toolCalls?: readonly LlmToolCall[]
  readonly toolCallId?: string
  readonly toolName?: string
  readonly thinking?: string
  /** Older messages don't have it. */
  readonly providerParts?: ProviderParts
}

export interface LlmUsage {
  /** What the model read for the full price. What it had read before stands in `cacheReadTokens`, and only there. */
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens?: number
}

export type LlmStreamEvent =
  | { readonly type: 'text-delta'; readonly delta: string }
  | { readonly type: 'thinking-delta'; readonly delta: string }
  /** A piece of the arguments of a tool call, while the model still writes them. The whole call follows as `tool-call`. */
  | { readonly type: 'tool-input-delta'; readonly id: string; readonly name: string; readonly delta: string }
  | { readonly type: 'tool-call'; readonly call: LlmToolCall }
  /** Whoever goes on with this answer in the same turn keeps this with it. */
  | { readonly type: 'provider-parts'; readonly parts: ProviderParts }
  | { readonly type: 'usage'; readonly usage: LlmUsage }
  | { readonly type: 'done'; readonly stopReason: string; readonly routeUsed: string }

export type ProviderProtocol = 'openai' | 'anthropic' | 'gemini'
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max'

export interface LlmStreamRequest {
  readonly route: string
  /** Internal provenance retained across prompt formatting, compaction and fallback. Never serialized to providers. */
  readonly sourceKinds?: readonly ('tool' | LlmAttachment['kind'])[]
  /** An explicit single-model selection never probes alternative model names. */
  readonly exactModel?: boolean
  /** Router permission checked again just before each transmission, including retries. */
  readonly mayDispatch?: () => boolean
  readonly fallbackRoute?: string
  readonly messages: readonly LlmMessage[]
  readonly systemPrompt?: string
  readonly tools?: readonly NyxToolSchema[]
  readonly maxTokens?: number
  /** Includes reasoning. The router has reserved no more than this. */
  readonly maxBilledOutputTokens?: number
  readonly temperature?: number
  readonly reasoningEffort?: ReasoningEffort
  readonly purpose?: 'interactive' | 'auxiliary' | 'transcription'
  readonly sessionId?: string
  readonly enablePromptCaching?: boolean
  readonly maxRetries?: number
  /** How long a provider may say nothing. Without it, long enough for a model that thinks. */
  readonly patienceMs?: number
  readonly signal?: AbortSignal
}

export interface LlmTurnOutput {
  readonly text: string
  readonly thinking: string
  readonly toolCalls: readonly LlmToolCall[]
  readonly usage: LlmUsage
  readonly stopReason: string
  readonly routeUsed: string
}

export interface ResolvedEndpoint {
  readonly provider: string
  readonly model: string
  readonly baseUrl: string
  readonly protocol?: ProviderProtocol
  readonly apiKey?: string
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly fetchFn?: typeof fetch
}

export class LlmHttpError extends Error {
  readonly status: number
  readonly provider: string
  readonly model: string

  constructor(provider: string, model: string, status: number, body: string) {
    super(`LLM request failed (${provider}/${model} HTTP ${status}): ${body.slice(0, 400)}`)
    this.name = 'LlmHttpError'
    this.status = status
    this.provider = provider
    this.model = model
  }
}

export function splitRoute(route: string): { provider: string; model: string } {
  const trimmed = route.trim()
  const idx = trimmed.indexOf('/')
  if (idx <= 0) {
    return { provider: 'deepseek', model: trimmed || 'deepseek-flash' }
  }
  return {
    provider: trimmed.slice(0, idx).toLowerCase(),
    model: trimmed.slice(idx + 1),
  }
}
