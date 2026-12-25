/**
 * Native Anthropic `/v1/messages` SSE streaming driver (Claude Max OAuth + API Key).
 * @module @nyx-os/llm/drivers/anthropic
 */

import {
  LlmHttpError,
  type LlmAttachment,
  type LlmMessage,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type ResolvedEndpoint,
} from '../types.ts'
import { answerLimit, cutOff, openStream, readArguments } from './request.ts'

function attachmentToAnthropicBlock(att: LlmAttachment): Record<string, unknown> {
  if (att.kind === 'image') {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: att.mimeType,
        data: att.dataBase64,
      },
    }
  }
  if (att.kind === 'document') {
    if (att.mimeType === 'application/pdf' && att.dataBase64 !== undefined && att.dataBase64.length > 0) {
      return {
        type: 'document',
        source: {
          type: 'base64',
          media_type: 'application/pdf',
          data: att.dataBase64,
        },
      }
    }
    return {
      type: 'text',
      text: att.text ?? `[Document: ${att.filename ?? att.mimeType}]`,
    }
  }
  return {
    type: 'text',
    text: att.transcript ? `[Voice transcript]: ${att.transcript}` : `[Audio: ${att.mimeType}]`,
  }
}

export function formatAnthropicMessages(messages: readonly LlmMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  let lastWasTool = false
  for (const msg of messages) {
    if (msg.role === 'system') continue
    if (msg.role === 'tool') {
      const hasAtts = msg.attachments !== undefined && msg.attachments.length > 0
      const toolContent: unknown = hasAtts
        ? [
          { type: 'text', text: msg.content },
          ...(msg.attachments ?? []).map(attachmentToAnthropicBlock),
        ]
        : msg.content
      const block = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId ?? 'unknown',
        content: toolContent,
      }
      if (lastWasTool && out.length > 0) {
        const prev = out[out.length - 1] as { content?: Record<string, unknown>[] }
        if (Array.isArray(prev.content)) {
          prev.content.push(block)
          continue
        }
      }
      out.push({
        role: 'user',
        content: [block],
      })
      lastWasTool = true
      continue
    }
    lastWasTool = false
    if (msg.role === 'assistant' && msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
      const blocks: Record<string, unknown>[] = []
      if (msg.content.length > 0) {
        blocks.push({ type: 'text', text: msg.content })
      }
      for (const call of msg.toolCalls) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments })
      }
      out.push({ role: 'assistant', content: blocks })
      continue
    }
    if (msg.role === 'user' && msg.attachments !== undefined && msg.attachments.length > 0) {
      const blocks: Record<string, unknown>[] = []
      if (msg.content.length > 0) {
        blocks.push({ type: 'text', text: msg.content })
      }
      for (const att of msg.attachments) {
        blocks.push(attachmentToAnthropicBlock(att))
      }
      out.push({ role: 'user', content: blocks })
      continue
    }
    out.push({ role: msg.role, content: msg.content })
  }
  return out
}

/** These think before every answer. How much is set with the effort, and it counts towards the longest answer. */
const THINKS_FIRST = /claude-(?:fable|mythos|opus|sonnet|haiku)-[5-9]/

export function buildAnthropicPayload(
  endpoint: ResolvedEndpoint,
  req: LlmStreamRequest,
): Record<string, unknown> {
  const cacheEnabled = req.enablePromptCaching !== false
  const sysParts = [
    ...(req.systemPrompt !== undefined && req.systemPrompt.length > 0 ? [req.systemPrompt] : []),
    ...req.messages.filter(m => m.role === 'system').map(m => m.content),
  ]
  const systemField = sysParts.length === 0
    ? undefined
    : cacheEnabled
      ? [{ type: 'text', text: sysParts.join('\n\n'), cache_control: { type: 'ephemeral' } }]
      : sysParts.join('\n\n')
  const toolsField = req.tools !== undefined && req.tools.length > 0
    ? req.tools.map((t, idx, arr) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
      ...(cacheEnabled && idx === arr.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }))
    : undefined

  const thinksFirst = THINKS_FIRST.test(endpoint.model)
  const effort = req.reasoningEffort ?? (req.purpose === 'auxiliary' ? 'low' : undefined)

  return {
    model: endpoint.model,
    max_tokens: answerLimit(endpoint, req) ?? (thinksFirst ? 32_000 : 8192),
    stream: true,
    messages: formatAnthropicMessages(req.messages),
    ...(thinksFirst && effort !== undefined ? { output_config: { effort } } : {}),
    ...(systemField === undefined ? {} : { system: systemField }),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(toolsField === undefined ? {} : { tools: toolsField }),
  }
}

export async function* streamAnthropic(
  endpoint: ResolvedEndpoint,
  req: LlmStreamRequest,
): AsyncGenerator<LlmStreamEvent, void> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...endpoint.extraHeaders,
  }
  if (endpoint.oauthToken !== undefined && endpoint.oauthToken.length > 0) {
    headers.authorization = `Bearer ${endpoint.oauthToken}`
  } else if (endpoint.apiKey !== undefined && endpoint.apiKey.length > 0) {
    headers['x-api-key'] = endpoint.apiKey
  } else {
    throw new LlmHttpError(endpoint.provider, endpoint.model, 401, 'Missing ANTHROPIC_OAUTH_TOKEN or ANTHROPIC_API_KEY')
  }

  const payload = buildAnthropicPayload(endpoint, req)
  const url = `${endpoint.baseUrl.replace(/\/+$/, '')}/v1/messages`
  const answer = await openStream(endpoint, req, url, headers, payload)

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let stopReason: string | undefined
  const activeTools = new Map<number, { id: string; name: string; jsonBuf: string }>()

  for await (const raw of answer.lines()) {
    if (raw === '[DONE]') break
    let event: Record<string, unknown>
    try {
      event = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }
    const type = typeof event.type === 'string' ? event.type : ''
    if (type === 'error') {
      // It comes after a 200, when the provider fails in the middle of the answer.
      const problem = event.error as { type?: string } | undefined
      const status = { overloaded_error: 529, rate_limit_error: 429, authentication_error: 401, permission_error: 403, billing_error: 402, invalid_request_error: 400 }[problem?.type ?? '']
      throw new LlmHttpError(endpoint.provider, endpoint.model, status ?? 500, JSON.stringify(problem ?? {}))
    }
    if (type === 'message_start') {
      const msg = event.message as {
        usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
      } | undefined
      inputTokens = msg?.usage?.input_tokens ?? inputTokens
      cacheReadTokens = msg?.usage?.cache_read_input_tokens ?? cacheReadTokens
      cacheWriteTokens = msg?.usage?.cache_creation_input_tokens ?? cacheWriteTokens
    } else if (type === 'content_block_start') {
      const idx = typeof event.index === 'number' ? event.index : 0
      const block = event.content_block as { type?: string; id?: string; name?: string } | undefined
      if (block?.type === 'tool_use' && block.id !== undefined && block.name !== undefined) {
        activeTools.set(idx, { id: block.id, name: block.name, jsonBuf: '' })
      }
    } else if (type === 'content_block_delta') {
      const idx = typeof event.index === 'number' ? event.index : 0
      const delta = event.delta as { type?: string; text?: string; thinking?: string; partial_json?: string } | undefined
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        yield { type: 'text-delta', delta: delta.text }
      } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        yield { type: 'thinking-delta', delta: delta.thinking }
      } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const slot = activeTools.get(idx)
        if (slot !== undefined) {
          slot.jsonBuf += delta.partial_json
          yield { type: 'tool-input-delta', id: slot.id, name: slot.name, delta: delta.partial_json }
        }
      }
    } else if (type === 'content_block_stop') {
      const idx = typeof event.index === 'number' ? event.index : 0
      const slot = activeTools.get(idx)
      if (slot !== undefined) {
        activeTools.delete(idx)
        yield { type: 'tool-call', call: { id: slot.id, name: slot.name, ...readArguments(slot.jsonBuf) } }
      }
    } else if (type === 'message_delta') {
      const usage = event.usage as { output_tokens?: number } | undefined
      if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens
      const delta = event.delta as { stop_reason?: string } | undefined
      if (typeof delta?.stop_reason === 'string') stopReason = delta.stop_reason
    }
  }

  if (stopReason === undefined) throw cutOff(endpoint)

  yield {
    type: 'usage',
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    },
  }
  yield { type: 'done', stopReason, routeUsed: `${endpoint.provider}/${endpoint.model}` }
}
