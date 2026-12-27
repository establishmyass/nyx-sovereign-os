/**
 * Native Google Gemini `streamGenerateContent?alt=sse` driver.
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
import { AnswerOrder, piecesOf, startOfTurn } from './provider-parts.ts'
import { answerLimit, cutOff, openStream, versionedBase } from './request.ts'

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

/** Google's own word for a call that another model made. Without any signature it refuses the turn. */
const NOT_SIGNED = 'skip_thought_signature_validator'
/** These sign their calls, and take files inside a result. */
const signsCalls = (model: string): boolean => !/gemini-[12]\b/.test(model)
/** These take a level of thinking: https://aistudio.google.com/docs/thinking */
// Only models documented to support Extra High receive it.
const TAKES_XHIGH = /^gemini-(?:4-neon|helium)(?:-|$)/
const TAKES_LEVEL = /^gemini-(?:4-|helium|3\.[1-9])/

export function formatGeminiContents(messages: readonly LlmMessage[], model: string = 'gemini-4-neon'): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const start = startOfTurn(messages)
  let results: Record<string, unknown>[] | undefined
  for (const [index, msg] of messages.entries()) {
    if (msg.role === 'system') continue
    if (msg.role === 'tool') {
      // Beside a result, a picture would count as a new question from the owner.
      const files = (msg.attachments ?? []).map(attachmentToGeminiPart)
      const inside = signsCalls(model) ? files.filter(part => part.inlineData !== undefined) : []
      if (results === undefined) {
        results = []
        out.push({ role: 'user', parts: results })
      }
      results.push({
        functionResponse: {
          ...(msg.toolCallId === undefined ? {} : { id: msg.toolCallId }),
          name: msg.toolName ?? 'tool',
          response: { result: msg.content },
          ...(inside.length === 0 ? {} : { parts: inside }),
        },
      }, ...files.filter(part => !inside.includes(part)))
      continue
    }
    results = undefined
    if (msg.role === 'assistant') {
      const pieces = piecesOf(msg)
      const first = pieces.find(piece => piece.call !== undefined)
      const parts = pieces.map(({ text, call, own }) => ({
        ...(call === undefined ? { text: text ?? '' } : { functionCall: { id: call.id, name: call.name, args: call.arguments } }),
        ...(call !== undefined && call === first?.call && index >= start && signsCalls(model) ? { thoughtSignature: NOT_SIGNED } : {}),
        ...own,
      }))
      out.push({ role: 'model', parts: parts.length === 0 ? [{ text: '' }] : parts })
      continue
    }
    const files = (msg.attachments ?? []).map(attachmentToGeminiPart)
    out.push({ role: 'user', parts: [...(msg.content.length > 0 || files.length === 0 ? [{ text: msg.content }] : []), ...files] })
  }
  return out
}

export async function* streamGemini(
  endpoint: ResolvedEndpoint,
  req: LlmStreamRequest,
): AsyncGenerator<LlmStreamEvent, void> {
  const base = versionedBase(endpoint.baseUrl, 'v1beta')
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const url = `${base}/models/${encodeURIComponent(endpoint.model)}:streamGenerateContent?alt=sse`

  if (endpoint.apiKey !== undefined && endpoint.apiKey.length > 0) {
    headers['x-goog-api-key'] = endpoint.apiKey
  } else {
    throw new LlmHttpError(endpoint.provider, endpoint.model, 401, 'Missing GEMINI_API_KEY')
  }

  const sysParts = [
    ...(req.systemPrompt !== undefined && req.systemPrompt.length > 0 ? [req.systemPrompt] : []),
    ...req.messages.filter(m => m.role === 'system').map(m => m.content),
  ]
  const limit = answerLimit(endpoint, req)
  const payload: Record<string, unknown> = {
    contents: formatGeminiContents(req.messages, endpoint.model),
    ...(sysParts.length > 0 ? { systemInstruction: { parts: [{ text: sysParts.join('\n\n') }] } } : {}),
    generationConfig: {
      ...(limit === undefined ? {} : { maxOutputTokens: limit }),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.reasoningEffort !== undefined && TAKES_LEVEL.test(endpoint.model) ? { thinkingConfig: { thinkingLevel: req.reasoningEffort === 'max' ? (TAKES_XHIGH.test(endpoint.model) ? 'xhigh' : 'high') : req.reasoningEffort } } : {}),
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
  const order = new AnswerOrder()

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
      content?: { parts?: { text?: string; thought?: boolean; thoughtSignature?: string; functionCall?: { id?: string; name?: string; args?: Record<string, unknown> } }[] }
    } | undefined
    if (typeof first?.finishReason === 'string') stopReason = first.finishReason
    const parts = first?.content?.parts ?? []
    for (const part of parts) {
      const signature = part.thoughtSignature === undefined ? undefined : { thoughtSignature: part.thoughtSignature }
      if (part.functionCall?.name !== undefined) {
        const id = part.functionCall.id ?? `gem_${randomUUID().slice(0, 8)}`
        order.call(id, signature)
        yield { type: 'tool-call', call: { id, name: part.functionCall.name, arguments: part.functionCall.args ?? {} } }
      } else if (part.thought === true) {
        if (part.text) yield { type: 'thinking-delta', delta: part.text }
      } else {
        // The signature of an answer in words may come last, with no words in it.
        order.words(part.text ?? '', signature)
        if (part.text) yield { type: 'text-delta', delta: part.text }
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

  yield* order.events(endpoint)
  yield { type: 'usage', usage: { inputTokens: Math.max(0, inputTokens - cacheReadTokens), outputTokens, cacheReadTokens } }
  yield { type: 'done', stopReason, routeUsed: `${endpoint.provider}/${endpoint.model}` }
}
