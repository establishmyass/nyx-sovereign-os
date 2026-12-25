/**
 * Native Google Gemini `streamGenerateContent?alt=sse` driver (Gemini Ultra 5x + AI Studio).
 * @module @nyx-os/llm/drivers/gemini
 */

import { randomUUID } from 'node:crypto'
import {
  LlmHttpError,
  type LlmAttachment,
  type LlmMessage,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type ResolvedEndpoint,
} from '../types.ts'
import { answerLimit, cutOff, openStream } from './request.ts'

function attachmentToGeminiPart(att: LlmAttachment): Record<string, unknown> {
  if (att.kind === 'image' || att.kind === 'audio') {
    return { inlineData: { mimeType: att.mimeType, data: att.dataBase64 } }
  }
  if (att.dataBase64 !== undefined && att.dataBase64.length > 0) {
    return { inlineData: { mimeType: att.mimeType, data: att.dataBase64 } }
  }
  return { text: att.text ?? `[Document: ${att.filename ?? att.mimeType}]` }
}

/** Recursively strip JSON Schema keywords rejected by Gemini v1beta functionDeclarations. */
export function sanitizeGeminiSchema(schema: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  const cleanNode = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(cleanNode)
    if (typeof node !== 'object' || node === null) return node
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node)) {
      if (k === 'additionalProperties' || k === '$schema' || k === '$defs' || k === 'default') continue
      out[k] = cleanNode(v)
    }
    return out
  }
  const cleaned = cleanNode(schema) as Record<string, unknown>
  if (cleaned.type === 'object') {
    const props = cleaned.properties
    if (typeof props !== 'object' || props === null || Object.keys(props).length === 0) {
      return undefined
    }
  }
  return cleaned
}

export function formatGeminiContents(messages: readonly LlmMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  let lastWasTool = false
  for (const msg of messages) {
    if (msg.role === 'system') continue
    if (msg.role === 'tool') {
      const parts: Record<string, unknown>[] = [{
        functionResponse: {
          name: msg.toolName ?? 'tool',
          response: { result: msg.content },
        },
      }]
      if (msg.attachments !== undefined && msg.attachments.length > 0) {
        for (const att of msg.attachments) {
          parts.push(attachmentToGeminiPart(att))
        }
      }
      if (lastWasTool && out.length > 0) {
        const prev = out[out.length - 1] as { parts?: Record<string, unknown>[] }
        if (Array.isArray(prev.parts)) {
          prev.parts.push(...parts)
          continue
        }
      }
      out.push({ role: 'user', parts })
      lastWasTool = true
      continue
    }
    lastWasTool = false
    if (msg.role === 'assistant' && msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
      const parts: Record<string, unknown>[] = []
      if (msg.content.length > 0) parts.push({ text: msg.content })
      for (const call of msg.toolCalls) {
        parts.push({ functionCall: { name: call.name, args: call.arguments } })
      }
      out.push({ role: 'model', parts })
      continue
    }
    const parts: Record<string, unknown>[] = []
    if (msg.content.length > 0 || msg.attachments === undefined || msg.attachments.length === 0) {
      parts.push({ text: msg.content })
    }
    if (msg.attachments !== undefined) {
      for (const att of msg.attachments) {
        parts.push(attachmentToGeminiPart(att))
      }
    }
    out.push({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts,
    })
  }
  return out
}

export async function* streamGemini(
  endpoint: ResolvedEndpoint,
  req: LlmStreamRequest,
): AsyncGenerator<LlmStreamEvent, void> {
  const base = endpoint.baseUrl.replace(/\/+$/, '')
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const url = `${base}/v1beta/models/${encodeURIComponent(endpoint.model)}:streamGenerateContent?alt=sse`

  if (endpoint.oauthToken !== undefined && endpoint.oauthToken.length > 0) {
    headers.authorization = `Bearer ${endpoint.oauthToken}`
  } else if (endpoint.apiKey !== undefined && endpoint.apiKey.length > 0) {
    headers['x-goog-api-key'] = endpoint.apiKey
  } else {
    throw new LlmHttpError(endpoint.provider, endpoint.model, 401, 'Missing GEMINI_API_KEY or GOOGLE_OAUTH_ACCESS_TOKEN')
  }

  const sysParts = [
    ...(req.systemPrompt !== undefined && req.systemPrompt.length > 0 ? [req.systemPrompt] : []),
    ...req.messages.filter(m => m.role === 'system').map(m => m.content),
  ]
  const limit = answerLimit(endpoint, req)
  const payload: Record<string, unknown> = {
    contents: formatGeminiContents(req.messages),
    ...(sysParts.length > 0 ? { systemInstruction: { parts: [{ text: sysParts.join('\n\n') }] } } : {}),
    generationConfig: {
      ...(limit === undefined ? {} : { maxOutputTokens: limit }),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    },
    ...(req.tools !== undefined && req.tools.length > 0 ? {
      tools: [{
        functionDeclarations: req.tools.map((t) => {
          const cleanParams = sanitizeGeminiSchema(t.inputSchema)
          return {
            name: t.name,
            description: t.description,
            ...(cleanParams === undefined ? {} : { parameters: cleanParams }),
          }
        }),
      }],
    } : {}),
  }

  const answer = await openStream(endpoint, req, url, headers, payload)

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let stopReason: string | undefined

  for await (const raw of answer.lines()) {
    if (raw === '[DONE]') break
    let chunk: Record<string, unknown>
    try {
      chunk = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }
    if (typeof chunk.error === 'object' && chunk.error !== null) {
      const { code } = chunk.error as { code?: unknown }
      throw new LlmHttpError(endpoint.provider, endpoint.model, typeof code === 'number' ? code : 500, JSON.stringify(chunk.error))
    }
    // A question that Google refuses has no answer in it at all, only the reason.
    const { blockReason } = (chunk.promptFeedback ?? {}) as { blockReason?: string }
    if (typeof blockReason === 'string') stopReason = blockReason
    const candidates = Array.isArray(chunk.candidates) ? chunk.candidates : []
    const first = candidates[0] as {
      finishReason?: string
      content?: { parts?: { text?: string; thought?: boolean; functionCall?: { name?: string; args?: Record<string, unknown> } }[] }
    } | undefined
    if (typeof first?.finishReason === 'string') stopReason = first.finishReason
    const parts = first?.content?.parts ?? []
    for (const part of parts) {
      if (typeof part.text === 'string' && part.text.length > 0) {
        if (part.thought === true) {
          yield { type: 'thinking-delta', delta: part.text }
        } else {
          yield { type: 'text-delta', delta: part.text }
        }
      } else if (part.functionCall?.name !== undefined) {
        yield {
          type: 'tool-call',
          call: {
            id: `gem_${randomUUID().slice(0, 8)}`,
            name: part.functionCall.name,
            arguments: part.functionCall.args ?? {},
          },
        }
      }
    }
    const meta = chunk.usageMetadata as {
      promptTokenCount?: number
      candidatesTokenCount?: number
      thoughtsTokenCount?: number
      cachedContentTokenCount?: number
    } | undefined
    if (meta !== undefined) {
      inputTokens = meta.promptTokenCount ?? inputTokens
      // Google counts what the model thinks apart from the answer, and charges both the same.
      outputTokens = meta.candidatesTokenCount === undefined && meta.thoughtsTokenCount === undefined ? outputTokens : (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0)
      cacheReadTokens = meta.cachedContentTokenCount ?? cacheReadTokens
    }
  }

  if (stopReason === undefined) throw cutOff(endpoint)

  yield { type: 'usage', usage: { inputTokens: Math.max(0, inputTokens - cacheReadTokens), outputTokens, cacheReadTokens } }
  yield { type: 'done', stopReason, routeUsed: `${endpoint.provider}/${endpoint.model}` }
}
