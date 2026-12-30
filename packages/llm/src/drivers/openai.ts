/**
 * Universal OpenAI-compatible `/chat/completions` SSE streaming driver.
 * Powers DeepSeek, Kimi, GLM, MiniMax, OpenRouter, every other provider that speaks it, and the owner's own addresses.
 * @module @nyx-os/llm/drivers/openai
 */

import { findProviderPreset } from '../catalog.ts'
import { profileOf } from '../profile.ts'
import {
  LlmHttpError,
  type LlmAttachment,
  type LlmMessage,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type ResolvedEndpoint,
} from '../types.ts'
import { AnswerOrder } from './provider-parts.ts'
import { answerLimit, cutOff, openStream, readArguments, splitUsage } from './request.ts'

function attachmentToOpenAiPart(att: LlmAttachment): Record<string, unknown> {
  if (att.kind === 'image') {
    return {
      type: 'image_url',
      image_url: { url: `data:${att.mimeType};base64,${att.dataBase64}` },
    }
  }
  if (att.kind === 'audio') {
    if (att.transcript) {
      return { type: 'text', text: `[Voice transcript]: ${att.transcript}` }
    }
    const format = att.mimeType.includes('wav') ? 'wav' : 'mp3'
    return { type: 'input_audio', input_audio: { data: att.dataBase64, format } }
  }
  return {
    type: 'text',
    text: att.text ?? `[Document: ${att.filename ?? att.mimeType}]`,
  }
}

/**
 * DeepSeek refuses a request that carries tools unless every earlier assistant message still has its
 * `reasoning_content` (https://api-docs.deepseek.com/guides/thinking_mode/).
 */
function mustReturnReasoning(endpoint: ResolvedEndpoint): boolean {
  if (endpoint.provider === 'deepseek') return true
  try {
    return new URL(endpoint.baseUrl).hostname === 'api.deepseek.com'
  } catch {
    return false
  }
}

/**
 * These ask for it too, but go on without it where there was none: https://platform.kimi.ai/docs/guide/use-thinking-models,
 * https://docs.z.ai/guides/capabilities/thinking-mode and https://platform.minimax.io/docs/guides/text-m2-function-call
 */
const WANT_REASONING = /^(?:moonshot|kimi|zai|zhipu|glm-coding|minimax)/

/** A relay cuts sealed reasoning into pieces for the stream. They have to go back whole: https://openrouter.ai/docs/guides/best-practices/reasoning-tokens */
function addDetail(details: Record<string, unknown>[], piece: Record<string, unknown>): void {
  const last = details.at(-1)
  if (last === undefined || last.type !== piece.type || last.index !== piece.index || piece.type === 'reasoning.encrypted') {
    details.push({ ...piece })
    return
  }
  for (const [name, value] of Object.entries(piece)) {
    if (value === null || value === undefined) continue
    last[name] = (name === 'text' || name === 'summary') && typeof last[name] === 'string' ? last[name] + String(value) : value
  }
}

export function formatOpenAiMessages(
  messages: readonly LlmMessage[],
  systemPrompt?: string,
  options: { readonly returnReasoning?: boolean | 'where-there-is-some' } = {},
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const pendingVisualMessages: Record<string, unknown>[] = []
  const flushVisuals = (): void => {
    while (pendingVisualMessages.length > 0) {
      const vis = pendingVisualMessages.shift()
      if (vis !== undefined) out.push(vis)
    }
  }
  if (systemPrompt !== undefined && systemPrompt.length > 0) {
    out.push({ role: 'system', content: systemPrompt })
  }
  for (const msg of messages) {
    if (msg.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId ?? 'unknown',
        content: msg.content,
      })
      const images = (msg.attachments ?? []).filter(att => att.kind === 'image')
      if (images.length > 0) {
        pendingVisualMessages.push({
          role: 'user',
          content: [
            { type: 'text', text: `[Visual frame from tool ${msg.toolName ?? 'tool'}]` },
            ...images.map(attachmentToOpenAiPart),
          ],
        })
      }
      continue
    }
    flushVisuals()
    const details = msg.providerParts?.order.flatMap(({ own }) => own ?? []) ?? []
    const reasoning = {
      ...(msg.role === 'assistant' && (options.returnReasoning === true || (options.returnReasoning === 'where-there-is-some' && msg.thinking)) ? { reasoning_content: msg.thinking ?? '' } : {}),
      ...(details.length === 0 ? {} : { reasoning_details: details }),
    }
    if (msg.role === 'assistant' && msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: msg.content.length > 0 ? msg.content : null,
        ...reasoning,
        tool_calls: msg.toolCalls.map(call => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      })
      continue
    }
    if (msg.role === 'user' && msg.attachments !== undefined && msg.attachments.length > 0) {
      const parts: Record<string, unknown>[] = []
      if (msg.content.length > 0) {
        parts.push({ type: 'text', text: msg.content })
      }
      for (const att of msg.attachments) {
        parts.push(attachmentToOpenAiPart(att))
      }
      out.push({ role: 'user', content: parts })
      continue
    }
    out.push({ role: msg.role, content: msg.content, ...reasoning })
  }
  flushVisuals()
  return out
}

export async function* streamOpenAiCompatible(
  endpoint: ResolvedEndpoint,
  req: LlmStreamRequest,
): AsyncGenerator<LlmStreamEvent, void> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...endpoint.extraHeaders,
  }
  const token = endpoint.apiKey
  const isKeylessAllowed = endpoint.provider === 'ollama'
    || endpoint.provider === 'lmstudio'
    || !/^https:\/\//i.test(endpoint.baseUrl)
  if (token !== undefined && token.length > 0) {
    headers.authorization = `Bearer ${token}`
  } else if (!isKeylessAllowed) {
    throw new LlmHttpError(endpoint.provider, endpoint.model, 401, `Missing API key for provider "${endpoint.provider}".`)
  }

  const base = endpoint.baseUrl.replace(/\/+$/, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const isOpenAi = findProviderPreset(endpoint.provider)?.id === 'openai'
  const supportsReasoningEffort = isOpenAi || ['openrouter', 'xai', 'deepseek'].includes(endpoint.provider)
  // DeepSeek takes `max` as it is. The others stop at `high`.
  const topEffort = endpoint.provider === 'deepseek' ? 'max' : 'high'

  const limit = answerLimit(endpoint, req)

  const payload: Record<string, unknown> = {
    model: endpoint.model,
    stream: true,
    stream_options: { include_usage: true },
    messages: formatOpenAiMessages(req.messages, req.systemPrompt, { returnReasoning: mustReturnReasoning(endpoint) || (WANT_REASONING.test(endpoint.provider) ? 'where-there-is-some' : false) }),
    ...(endpoint.provider === 'deepseek' && req.reasoningEffort === 'max' ? { thinking: { type: 'enabled' } } : {}),
    ...(limit === undefined ? {} : { [isOpenAi ? 'max_completion_tokens' : 'max_tokens']: limit }),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    // Behind this relay, Claude remembers the conversation only when it is asked to: https://openrouter.ai/docs/guides/best-practices/prompt-caching
    ...(endpoint.provider === 'openrouter' && req.enablePromptCaching !== false && profileOf(endpoint.model, 0).cache === 'marked' ? { cache_control: { type: 'ephemeral' } } : {}),
    ...(req.reasoningEffort !== undefined && supportsReasoningEffort
      ? { reasoning_effort: req.reasoningEffort === 'max' ? topEffort : req.reasoningEffort }
      : {}),
    ...(req.tools !== undefined && req.tools.length > 0 ? {
      tools: req.tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      })),
    } : {}),
  }

  const answer = await openStream(endpoint, req, url, headers, payload)

  // Zhipu / Z.ai can return HTTP 200 JSON error envelopes (e.g. code 1000..1005 auth failures).
  const contentType = (answer.response.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    const text = await answer.text()
    let parsed: { success?: boolean; code?: number | string; error?: unknown } | undefined
    try {
      parsed = JSON.parse(text) as { success?: boolean; code?: number | string; error?: unknown }
    } catch {
      parsed = undefined
    }
    if (parsed !== undefined && (parsed.success === false || parsed.error !== undefined)) {
      const code = Number(parsed.code)
      const mappedStatus = code >= 1000 && code <= 1005
        ? 401
        : (code === 1113 || (code >= 1302 && code <= 1399))
            ? 429
            : code === 1220
              ? 403
              : 400
      throw new LlmHttpError(endpoint.provider, endpoint.model, mappedStatus, text)
    }
    throw new LlmHttpError(endpoint.provider, endpoint.model, 502, `Unexpected non-SSE JSON response: ${text.slice(0, 300)}`)
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let stopReason: string | undefined
  let sawEnd = false
  const details: Record<string, unknown>[] = []
  const order = new AnswerOrder()
  const toolBufs = new Map<number, { id: string; name: string; args: string }>()

  for await (const chunk of answer.events()) {
    if (chunk === '[DONE]') {
      sawEnd = true
      break
    }
    // Relays such as OpenRouter answer with 200 first, and say here that the model behind them failed.
    if (typeof chunk.error === 'object' && chunk.error !== null) {
      const { code } = chunk.error as { code?: unknown }
      throw new LlmHttpError(endpoint.provider, endpoint.model, typeof code === 'number' && code >= 400 && code < 600 ? code : 502, JSON.stringify(chunk.error))
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : []
    const choice = choices[0] as {
      finish_reason?: string | null
      delta?: {
        content?: string | null
        reasoning_content?: string | null
        reasoning?: string | null
        reasoning_details?: Record<string, unknown>[] | null
        tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
      }
    } | undefined
    if (typeof choice?.finish_reason === 'string') stopReason = choice.finish_reason
    if (stopReason === 'error') throw cutOff(endpoint)
    const delta = choice?.delta
    if (delta?.content != null && typeof delta.content !== 'string') throw cutOff(endpoint)
    if (delta?.tool_calls != null && !Array.isArray(delta.tool_calls)) throw cutOff(endpoint)
    const thinking = delta?.reasoning_content ?? delta?.reasoning
    if (typeof thinking === 'string' && thinking.length > 0) yield { type: 'thinking-delta', delta: thinking }
    if (Array.isArray(delta?.reasoning_details)) for (const piece of delta.reasoning_details) addDetail(details, piece)
    if (typeof delta?.content === 'string' && delta.content.length > 0) {
      order.words(delta.content)
      yield { type: 'text-delta', delta: delta.content }
    }
    if (Array.isArray(delta?.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (tc?.function?.arguments != null && typeof tc.function.arguments !== 'string') throw cutOff(endpoint)
        const idx = typeof tc.index === 'number' ? tc.index : 0
        const current = toolBufs.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: '', args: '' }
        if (typeof tc.id === 'string' && tc.id.length > 0) current.id = tc.id
        if (typeof tc.function?.name === 'string') current.name += tc.function.name
        if (typeof tc.function?.arguments === 'string') current.args += tc.function.arguments
        toolBufs.set(idx, current)
        if (current.name !== '') yield { type: 'tool-input-delta', id: current.id, name: current.name, delta: tc.function?.arguments ?? '' }
      }
    }
    const usage = chunk.usage as {
      prompt_tokens?: number
      completion_tokens?: number
      prompt_tokens_details?: { cached_tokens?: number, cache_write_tokens?: number }
      prompt_cache_hit_tokens?: number
    } | undefined
    if (usage !== undefined && usage !== null) {
      inputTokens = usage.prompt_tokens ?? inputTokens
      outputTokens = usage.completion_tokens ?? outputTokens
      cacheReadTokens = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? cacheReadTokens
      cacheWriteTokens = usage.prompt_tokens_details?.cache_write_tokens ?? cacheWriteTokens
    }
  }

  if (!sawEnd && stopReason === undefined) throw cutOff(endpoint)
  if (stopReason === 'tool_calls' && toolBufs.size === 0) throw cutOff(endpoint)

  for (const detail of details) order.block(detail)
  for (const [, slot] of [...toolBufs.entries()].sort((a, b) => a[0] - b[0])) {
    order.call({ id: slot.id, name: slot.name, ...readArguments(slot.args) })
  }
  yield* order.events(endpoint)
  yield { type: 'usage', usage: splitUsage(inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens) }
  yield { type: 'done', stopReason: stopReason ?? 'stop', routeUsed: `${endpoint.provider}/${endpoint.model}` }
}
