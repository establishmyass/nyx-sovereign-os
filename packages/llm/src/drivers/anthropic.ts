/**
 * Native Anthropic `/v1/messages` SSE streaming driver.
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
import { AnswerOrder, piecesOf } from './provider-parts.ts'
import { answerLimit, cutOff, openStream, readArguments, versionedBase } from './request.ts'

type Block = Record<string, unknown>
interface Message { readonly role: string, readonly content: Block[] }

function attachmentToAnthropicBlock(att: LlmAttachment): Block {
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

/** Text without a word in it is refused. */
const wordsBlock = (text: string): Block[] => text.trim() === '' ? [] : [{ type: 'text', text }]

/** An earlier answer, with each block of thinking where it stood. Its signature covers all that came before it. */
const answerBlocks = (message: LlmMessage): Block[] => piecesOf(message).flatMap(({ text, call, own }) => {
  if (call !== undefined) return [{ type: 'tool_use', id: call.id, name: call.name, input: call.arguments }]
  return text === undefined ? [{ ...own }] : wordsBlock(text)
})

export function formatAnthropicMessages(messages: readonly LlmMessage[]): Message[] {
  const out: Message[] = []
  let results: Block[] | undefined
  for (const msg of messages) {
    if (msg.role === 'system') continue
    if (msg.role === 'tool') {
      const files = (msg.attachments ?? []).map(attachmentToAnthropicBlock)
      const block = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId ?? 'unknown',
        content: files.length === 0 ? msg.content : [...wordsBlock(msg.content), ...files],
      }
      // All results of a step belong into one message.
      if (results === undefined) {
        results = []
        out.push({ role: 'user', content: results })
      }
      results.push(block)
      continue
    }
    results = undefined
    const content = msg.role === 'assistant' ? answerBlocks(msg) : [...wordsBlock(msg.content), ...(msg.attachments ?? []).map(attachmentToAnthropicBlock)]
    if (content.length > 0) out.push({ role: msg.role, content })
  }
  return out
}

const CACHE_MARK = { cache_control: { type: 'ephemeral' } }

/**
 * Mark where Claude should remember the conversation: at its end, for the next step, and at an earlier message of the
 * owner. From a mark it looks back only twenty blocks for something that it knows, and a long turn has more.
 */
function markForCache(messages: readonly Message[]): Message[] {
  const questions = messages.flatMap(({ role, content }, index) => role === 'user' && content[0]?.type !== 'tool_result' ? [index] : [])
  const end = messages.length - 1
  const marked = new Set([end, questions.findLast(index => index < end)])
  return messages.map((message, index) => marked.has(index) ? { ...message, content: [...message.content.slice(0, -1), { ...message.content.at(-1), ...CACHE_MARK }] } : message)
}

/** These think before every answer. How much is set with the effort, and it counts towards the longest answer. */
const THINKS_FIRST = /claude-(?:fable|mythos|opus|sonnet|haiku)-[5-9]/

/**
 * Their thinking counts only while everything before it stays the same: the system prompt, the tools and each earlier
 * message. Within a turn she may find a tool or have an old result shortened, and then the newest models answer 400,
 * unless they were told to do without the thinking that no longer fits.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
 */
const THINKING = { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } }
const THINKING_BETA = 'thinking-binding-controls-2026-08-01'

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
      ? [{ type: 'text', text: sysParts.join('\n\n'), ...CACHE_MARK }]
      : sysParts.join('\n\n')
  const toolsField = req.tools !== undefined && req.tools.length > 0
    ? req.tools.map((t, idx, arr) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
      ...(cacheEnabled && idx === arr.length - 1 ? CACHE_MARK : {}),
    }))
    : undefined

  const thinksFirst = THINKS_FIRST.test(endpoint.model)
  const effort = req.reasoningEffort ?? (req.purpose === 'auxiliary' ? 'low' : undefined)
  const messages = formatAnthropicMessages(req.messages)

  return {
    model: endpoint.model,
    max_tokens: answerLimit(endpoint, req) ?? (thinksFirst ? 32_000 : 8192),
    stream: true,
    // A single question, such as for notes, never comes back, and remembering it would only cost more.
    // Explicit keepalive pings set enablePromptCaching: true so tool-less turns still refresh their cache breakpoint.
    messages: cacheEnabled && (req.purpose !== 'auxiliary' || toolsField !== undefined || req.enablePromptCaching === true) ? markForCache(messages) : messages,
    ...(thinksFirst ? { thinking: THINKING } : {}),
    ...(thinksFirst && effort !== undefined ? { output_config: { effort } } : {}),
    ...(systemField === undefined ? {} : { system: systemField }),
    // The models that think first refuse it.
    ...(req.temperature !== undefined && !thinksFirst ? { temperature: req.temperature } : {}),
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
  if (endpoint.apiKey !== undefined && endpoint.apiKey.length > 0) {
    headers['x-api-key'] = endpoint.apiKey
  } else {
    throw new LlmHttpError(endpoint.provider, endpoint.model, 401, 'Missing ANTHROPIC_API_KEY')
  }

  const payload = buildAnthropicPayload(endpoint, req)
  if (payload.thinking !== undefined) headers['anthropic-beta'] = [headers['anthropic-beta'], THINKING_BETA].filter(Boolean).join(',')
  const url = `${versionedBase(endpoint.baseUrl, 'v1')}/messages`
  const answer = await openStream(endpoint, req, url, headers, payload)

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let stopReason: string | undefined
  const activeTools = new Map<number, { id: string; name: string; jsonBuf: string; input?: Record<string, unknown> }>()
  const thoughts = new Map<number, { thinking: string; signature: string }>()
  const order = new AnswerOrder()

  for await (const event of answer.events()) {
    if (event === '[DONE]') break
    const type = typeof event.type === 'string' ? event.type : ''
    if (type === 'message_stop') break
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
      const block = event.content_block as { type?: string; id?: string; name?: string; data?: string; input?: Record<string, unknown> } | undefined
      if (block?.type === 'thinking') thoughts.set(idx, { thinking: '', signature: '' })
      if (block?.type === 'redacted_thinking') order.block({ type: 'redacted_thinking', data: block.data ?? '' })
      if (block?.type === 'tool_use') {
        if (!block.id || !block.name || activeTools.has(idx)) throw cutOff(endpoint)
        activeTools.set(idx, { id: block.id, name: block.name, jsonBuf: '', ...(block.input === undefined ? {} : { input: block.input }) })
      }
    } else if (type === 'content_block_delta') {
      const idx = typeof event.index === 'number' ? event.index : 0
      const delta = event.delta as { type?: string; text?: string; thinking?: string; partial_json?: string; signature?: string } | undefined
      const thought = thoughts.get(idx)
      if (thought !== undefined) {
        thought.thinking += delta?.thinking ?? ''
        thought.signature += delta?.signature ?? ''
      }
      if (delta?.type === 'text_delta') {
        if (typeof delta.text !== 'string') throw cutOff(endpoint)
        order.words(delta.text)
        yield { type: 'text-delta', delta: delta.text }
      } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        yield { type: 'thinking-delta', delta: delta.thinking }
      } else if (delta?.type === 'input_json_delta') {
        const slot = activeTools.get(idx)
        if (!slot || typeof delta.partial_json !== 'string') throw cutOff(endpoint)
        slot.jsonBuf += delta.partial_json
        yield { type: 'tool-input-delta', id: slot.id, name: slot.name, delta: delta.partial_json }
      }
    } else if (type === 'content_block_stop') {
      const idx = typeof event.index === 'number' ? event.index : 0
      const thought = thoughts.get(idx)
      // Usually its text is empty. The signature holds the reasoning.
      if (thought !== undefined && thought.signature !== '') order.block({ type: 'thinking', ...thought })
      const slot = activeTools.get(idx)
      if (slot !== undefined) {
        activeTools.delete(idx)
        const args = slot.jsonBuf === '' && slot.input !== undefined ? { arguments: slot.input } : readArguments(slot.jsonBuf)
        order.call({ id: slot.id, name: slot.name, ...args })
      }
    } else if (type === 'message_delta') {
      const usage = event.usage as { output_tokens?: number } | undefined
      if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens
      const delta = event.delta as { stop_reason?: string } | undefined
      if (typeof delta?.stop_reason === 'string') stopReason = delta.stop_reason
    }
  }

  if (stopReason === undefined || activeTools.size > 0) throw cutOff(endpoint)

  yield* order.events(endpoint)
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
