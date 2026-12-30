/**
 * Streaming driver for `POST /v1/responses`, which OpenAI and xAI speak. The newest models of OpenAI take tools only
 * there, and xAI has given up the older way.
 *
 * Nothing is stored at the provider. Its reasoning comes back sealed, and goes along again with the next step of the
 * turn: https://developers.openai.com/api/docs/guides/reasoning#preserve-reasoning-without-stored-responses
 * @module @nyx-os/llm/drivers/responses
 */

import {
  LlmHttpError,
  type LlmAttachment,
  type LlmMessage,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type ReasoningEffort,
  type ResolvedEndpoint,
} from '../types.ts'
import { AnswerOrder, piecesOf } from './provider-parts.ts'
import { answerLimit, cutOff, openStream, readArguments, splitUsage } from './request.ts'

type Item = Record<string, unknown>

const isXai = ({ provider }: ResolvedEndpoint): boolean => provider === 'xai'

function attachmentToPart(att: LlmAttachment, takesPdf: boolean): Item {
  if (att.kind === 'image') return { type: 'input_image', image_url: `data:${att.mimeType};base64,${att.dataBase64}` }
  if (att.kind === 'audio') return { type: 'input_text', text: att.transcript ? `[Voice transcript]: ${att.transcript}` : `[Audio: ${att.mimeType}]` }
  if (takesPdf && att.mimeType === 'application/pdf' && att.dataBase64) {
    return { type: 'input_file', filename: att.filename ?? 'document.pdf', file_data: `data:application/pdf;base64,${att.dataBase64}` }
  }
  return { type: 'input_text', text: att.text ?? `[Document: ${att.filename ?? att.mimeType}]` }
}

export function formatResponsesInput(messages: readonly LlmMessage[], systemPrompt: string | undefined, endpoint: ResolvedEndpoint): Item[] {
  const forXai = isXai(endpoint)
  // At the start of the conversation it is remembered with it. As `instructions` it would be read again for the full price each time.
  const rules = forXai ? 'system' : 'developer'
  const input: Item[] = systemPrompt ? [{ role: rules, content: systemPrompt }] : []
  // xAI takes only words as a result, so its pictures follow once all results are there.
  let pictures: Item[] = []
  const showPictures = (): void => {
    input.push(...pictures)
    pictures = []
  }
  for (const msg of messages) {
    const files = (msg.attachments ?? []).map(att => attachmentToPart(att, !forXai))
    if (msg.role === 'tool') {
      const inside = files.length > 0 && !forXai
      input.push({ type: 'function_call_output', call_id: msg.toolCallId ?? 'unknown', output: inside ? [{ type: 'input_text', text: msg.content }, ...files] : msg.content })
      if (files.length > 0 && forXai) pictures.push({ role: 'user', content: [{ type: 'input_text', text: `[Visual frame from tool ${msg.toolName ?? 'tool'}]` }, ...files] })
      continue
    }
    showPictures()
    if (msg.role === 'assistant') {
      const calls = msg.toolCalls?.length ?? 0
      for (const { text, call, own } of piecesOf(msg)) {
        if (call !== undefined) input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) })
        else if (text === undefined) input.push({ ...own })
        // Without the phase, OpenAI's models take a word before a call for the end of the answer.
        else if (text !== '') input.push({ role: 'assistant', content: text, ...(forXai ? {} : { phase: calls > 0 ? 'commentary' : 'final_answer' }) })
      }
      continue
    }
    if (msg.role === 'system') input.push({ role: rules, content: msg.content })
    else input.push({ role: 'user', content: files.length === 0 ? msg.content : [...(msg.content === '' ? [] : [{ type: 'input_text', text: msg.content }]), ...files] })
  }
  showPictures()
  return input
}

/** `undefined` for a model that takes no such setting. */
function effortFor({ model }: ResolvedEndpoint, effort: ReasoningEffort | undefined): string | undefined {
  const base = model.replace(/-(?:latest|\d{4}-\d{2}-\d{2})$/, '')
  if (effort === undefined || !/^(?:gpt-(?:5(?!-chat)|[6-9])|o\d|grok-4\.[3-9]$)/.test(base)) return undefined
  // https://docs.x.ai/developers/model-capabilities/text/reasoning
  if (base === 'grok-4.3' && (effort === 'high' || effort === 'max')) return 'medium'
  // The older ones and xAI stop below that.
  return effort === 'max' && !/^gpt-(?:5\.6|[6-9])/.test(model) ? 'high' : effort
}

export function buildResponsesPayload(endpoint: ResolvedEndpoint, req: LlmStreamRequest): Item {
  const limit = answerLimit(endpoint, req)
  const effort = effortFor(endpoint, req.reasoningEffort)
  return {
    model: endpoint.model,
    stream: true,
    store: false,
    include: ['reasoning.encrypted_content'],
    input: formatResponsesInput(req.messages, req.systemPrompt, endpoint),
    ...(limit === undefined ? {} : { max_output_tokens: limit }),
    ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
    ...(effort === undefined ? {} : { reasoning: { effort } }),
    ...(req.tools === undefined || req.tools.length === 0 ? {} : {
      // Strict is the default at OpenAI, and it refuses every tool with an argument that may be left out.
      tools: req.tools.map(({ name, description, inputSchema }) => ({ type: 'function', name, description, parameters: inputSchema, ...(isXai(endpoint) ? {} : { strict: false }) })),
    }),
  }
}

interface OutputItem extends Item { readonly type?: string, readonly call_id?: string, readonly name?: string, readonly arguments?: string, readonly encrypted_content?: string | null }
interface Failure { readonly code?: string | null, readonly message?: string | null }
interface FinishedResponse {
  readonly error?: Failure | null
  readonly incomplete_details?: { readonly reason?: string } | null
  readonly usage?: { readonly input_tokens?: number, readonly output_tokens?: number, readonly input_tokens_details?: { readonly cached_tokens?: number, readonly cache_write_tokens?: number } } | null
}

/** The status that the same trouble has when it comes before the answer begins. */
function statusOf(code: string): number {
  if (/rate_limit|insufficient_quota/.test(code)) return 429
  if (/api_key|authentication/.test(code)) return 401
  if (/server_error|overloaded|slow_down|timeout/.test(code)) return 500
  return 400
}

/** The model itself, or a check on what it is asked, said no. */
const isRefusal = ({ code }: Failure): boolean => /policy|invalid_prompt/.test(code ?? '')

export async function* streamResponses(endpoint: ResolvedEndpoint, req: LlmStreamRequest): AsyncGenerator<LlmStreamEvent, void> {
  const { provider, model, apiKey = '' } = endpoint
  if (apiKey === '' && /^https:\/\//i.test(endpoint.baseUrl)) throw new LlmHttpError(provider, model, 401, `Missing API key for provider "${provider}".`)
  const headers = { 'content-type': 'application/json', ...endpoint.extraHeaders, ...(apiKey === '' ? {} : { authorization: `Bearer ${apiKey}` }) }
  const answer = await openStream(endpoint, req, `${endpoint.baseUrl.replace(/\/+$/, '')}/responses`, headers, buildResponsesPayload(endpoint, req))
  const fail = (failure: Failure): LlmHttpError => new LlmHttpError(provider, model, statusOf(failure.code ?? ''), JSON.stringify({ error: { code: failure.code, message: failure.message ?? 'nothing more' } }))

  const order = new AnswerOrder()
  const open = new Map<number, { readonly id: string, readonly name: string, args: string }>()
  const textParts = new Map<string, string>()
  let stopReason = 'end_turn'
  let end: FinishedResponse | undefined

  for await (const packet of answer.events()) {
    if (packet === '[DONE]') break
    const event = packet as {
      readonly type?: string, readonly delta?: string, readonly output_index?: number, readonly content_index?: number,
      readonly text?: string, readonly item?: OutputItem, readonly response?: FinishedResponse
    } & Failure
    const { type, delta = '', output_index: index = 0, item } = event
    if (type === 'response.output_text.delta' || type === 'response.output_text.done') {
      const key = `${index}:${event.content_index ?? 0}`
      const seen = textParts.get(key) ?? ''
      const piece = type === 'response.output_text.done' ? event.text : event.delta
      if (typeof piece !== 'string') throw cutOff(endpoint)
      // A gateway can omit a delta. Only append a missing suffix if the provider's final text agrees
      // with everything already shown. A discrepancy in the middle cannot be repaired by appending.
      const full = type === 'response.output_text.done' ? piece : seen + piece
      if (type === 'response.output_text.done' && !full.startsWith(seen)) throw cutOff(endpoint)
      textParts.set(key, full)
      const more = type === 'response.output_text.done' ? piece.slice(seen.length) : piece
      if (more) {
        order.words(more)
        yield { type: 'text-delta', delta: more }
      }
    } else if ((type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') && delta !== '') {
      yield { type: 'thinking-delta', delta }
    } else if (type === 'response.refusal.delta') {
      stopReason = 'refusal'
    } else if (type === 'response.output_item.added' && item?.type === 'function_call') {
      const call = { id: item.call_id ?? `call_${index}`, name: item.name ?? '' }
      open.set(index, { ...call, args: '' })
      yield { type: 'tool-input-delta', ...call, delta: '' }
    } else if (type === 'response.function_call_arguments.delta') {
      const call = open.get(index)
      if (call !== undefined) {
        if (typeof event.delta !== 'string') throw cutOff(endpoint)
        call.args += delta
        yield { type: 'tool-input-delta', id: call.id, name: call.name, delta }
      }
    } else if (type === 'response.output_item.done' && item?.type === 'function_call') {
      const added = open.get(index)
      open.delete(index)
      const id = item.call_id ?? added?.id ?? `call_${index}`
      const args = item.arguments || added?.args
      if (!args || typeof args !== 'string') throw cutOff(endpoint)
      order.call({ id, name: item.name ?? added?.name ?? '', ...readArguments(args) })
      if (stopReason === 'end_turn') stopReason = 'tool_use'
    } else if (type === 'response.output_item.done' && item?.type === 'reasoning') {
      if (item.encrypted_content) order.block(item)
    } else if (type === 'error' || type === 'response.failed') {
      const failure = event.response?.error ?? event
      if (!isRefusal(failure)) throw fail(failure)
      stopReason = 'refusal'
      end = event.response ?? {}
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      end = event.response ?? {}
      const reason = end.incomplete_details?.reason
      if (reason !== undefined) stopReason = reason === 'max_output_tokens' ? 'max_tokens' : reason
    }
    if (end !== undefined) break
  }
  if (end === undefined || open.size > 0) throw cutOff(endpoint)

  yield* order.events(endpoint)
  const { input_tokens: read = 0, output_tokens: outputTokens = 0, input_tokens_details: details } = end.usage ?? {}
  yield { type: 'usage', usage: splitUsage(read, outputTokens, details?.cached_tokens, details?.cache_write_tokens) }
  yield { type: 'done', stopReason, routeUsed: `${provider}/${model}` }
}
