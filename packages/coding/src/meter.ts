/** The limited provider operations that can be priced before lending a key. All amounts are microdollars. */
import { meteredModel, ratesForInput } from '@nyx-os/router'
import type { CodingAgent } from '@nyx-os/slots'

type Fields = Record<string, unknown>
const fields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export interface Quote {
  readonly maximum: number
  readonly payload: Fields
  /** Undefined means the reservation must stay in place. */
  receipt(body: string): number | undefined
}

function maximumCharge(model: NonNullable<ReturnType<typeof meteredModel>>, limit: number): number {
  const rates = ratesForInput(model, model.contextWindow)
  return Math.ceil(model.contextWindow * Math.max(rates.inputPerMillion, rates.cacheReadPerMillion, rates.cacheWritePerMillion ?? 0)
    + limit * rates.outputPerMillion)
}

const ALLOWED = new Set(['model', 'messages', 'max_tokens', 'stream', 'system', 'tools', 'tool_choice', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'thinking', 'metadata', 'cache_control', 'service_tier', 'output_config'])

/** Standard inference only. No long-lived cache, hosted tools, managed agents or priority service. */
function standard(value: unknown, depth = 0): boolean {
  if (depth > 64) return false
  if (Array.isArray(value)) return value.every(item => standard(item, depth + 1))
  if (!fields(value)) return true
  const cache = value.cache_control
  if (cache !== undefined && (!fields(cache) || cache.type !== 'ephemeral' || (cache.ttl !== undefined && cache.ttl !== '5m'))) return false
  return Object.values(value).every(item => standard(item, depth + 1))
}

const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
function isInlineAnthropicImage(block: Fields): boolean {
  return block.type === 'image' && fields(block.source) && block.source.type === 'base64'
    && typeof block.source.media_type === 'string' && INLINE_IMAGE_TYPES.has(block.source.media_type)
    && typeof block.source.data === 'string' && block.source.data.length > 0
}

function content(value: unknown): boolean {
  return typeof value === 'string' || (Array.isArray(value) && value.every(block => fields(block)
    && (isInlineAnthropicImage(block)
      || (['text', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking'].includes(String(block.type))
        && (block.type !== 'tool_result' || block.content === undefined || content(block.content))))))
}

function decode(body: string, stream: boolean): Fields | undefined {
  if (!stream) {
    const message: unknown = JSON.parse(body)
    return fields(message) && message.type === 'message' ? message : undefined
  }
  // Anthropic sends the initial input counts once and cumulative output counts in message_delta.
  let message: Fields | undefined
  let output: number | undefined
  let done = false
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const event: unknown = JSON.parse(line.slice(5))
    if (!fields(event) || done) return undefined
    if (event.type === 'message_start' && fields(event.message) && !message) message = event.message
    else if (event.type === 'message_delta' && message && fields(event.usage) && count(event.usage.output_tokens)) {
      if (output !== undefined && event.usage.output_tokens < output) return undefined
      output = event.usage.output_tokens
    } else if (event.type === 'message_stop' && message && output !== undefined) done = true
    else if (!['ping', 'content_block_start', 'content_block_delta', 'content_block_stop'].includes(String(event.type))) return undefined
  }
  if (!done || !message || !fields(message.usage)) return undefined
  return { ...message, usage: { ...message.usage, output_tokens: output } }
}

const ORIGINS = {
  'x-api-key': 'https://api.anthropic.com',
  authorization: 'https://api.openai.com',
  'x-goog-api-key': 'https://generativelanguage.googleapis.com',
} as const

export function canMeter(provider: CodingAgent['provider']): boolean {
  return provider !== undefined && (provider.origin === ORIGINS[provider.header] || /^http:\/\/127\.0\.0\.1:\d+$/.test(provider.origin))
}

export function quote(provider: CodingAgent['provider'], path: string, body: unknown): Quote | undefined {
  if (!canMeter(provider) || !fields(body)) return undefined
  if (provider?.header === 'authorization') return path === '/v1/responses' ? responses(body) : undefined
  if (provider?.header === 'x-goog-api-key') return gemini(path, body)
  if (path !== '/v1/messages' || typeof body.model !== 'string'
    || !count(body.max_tokens) || body.max_tokens === 0 || Object.keys(body).some(key => !ALLOWED.has(key))
    || (body.stream !== undefined && typeof body.stream !== 'boolean')
    || (body.service_tier !== undefined && body.service_tier !== 'standard_only')
    || !standard(body) || !Array.isArray(body.messages) || !body.messages.length
    || !body.messages.every(message => fields(message) && content(message.content))
    || (body.system !== undefined && !content(body.system))
    || (body.tools !== undefined && (!Array.isArray(body.tools) || !body.tools.every(tool =>
      fields(tool) && typeof tool.name === 'string' && fields(tool.input_schema) && (tool.type === undefined || tool.type === 'custom'))))) return undefined

  const model = meteredModel('anthropic', body.model)
  if (!model || !/^claude-(?:haiku|sonnet|opus|fable)-\d+-\d+$/.test(model.id) || body.max_tokens > model.maxOutputTokens) return undefined
  const { inputPerMillion: input, outputPerMillion: output, cacheReadPerMillion: read, cacheWritePerMillion: write } = model
  if (write === undefined || ![input, output, read, write].every(rate => rate > 0 && Number.isFinite(rate))) return undefined
  // Bound the entire context, including any provider-added tokens. The agent never supplies the input count.
  const limit = body.max_tokens
  const maximum = maximumCharge(model, limit)
  return {
    maximum,
    payload: { ...body, service_tier: 'standard_only' },
    receipt(data) {
      let message: Fields | undefined
      try { message = decode(data, body.stream === true) } catch { return undefined }
      if (message?.model !== model.id || !fields(message.usage)) return undefined
      const { input_tokens: prompt, output_tokens: generated, cache_read_input_tokens: cached,
        cache_creation_input_tokens: written, service_tier: tier, server_tool_use: server } = message.usage
      if (!count(prompt) || !count(generated) || !count(cached) || !count(written) || generated > limit
        || prompt + cached + written === 0 || prompt + cached + written > model.contextWindow
        || (tier !== undefined && tier !== 'standard') || server != null) return undefined
      const rates = ratesForInput(model, prompt + cached + written)
      return Math.ceil(prompt * rates.inputPerMillion + generated * rates.outputPerMillion + cached * rates.cacheReadPerMillion
        + written * (rates.cacheWritePerMillion ?? write))
    },
  }
}

/** Both providers include cache reads within the prompt count and send cumulative totals at completion. */
function completed(data: string, stream: boolean, openai: boolean): Fields | undefined {
  if (!stream) {
    const body: unknown = JSON.parse(data)
    return fields(body) ? body : undefined
  }
  let last: Fields | undefined
  for (const line of data.split(/\r?\n/)) {
    if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') continue
    const event: unknown = JSON.parse(line.slice(5))
    if (!fields(event) || event.error !== undefined) return undefined
    if (!openai) last = event
    else if (event.type === 'response.completed' && !last && fields(event.response)) last = event.response
    else if (last || event.type === 'response.failed' || event.type === 'response.incomplete') return undefined
  }
  return last
}

const RESPONSES = new Set(['model', 'input', 'instructions', 'max_output_tokens', 'stream', 'store', 'text', 'reasoning', 'tools', 'tool_choice', 'parallel_tool_calls', 'service_tier', 'include', 'prompt_cache_key', 'metadata', 'temperature', 'top_p', 'truncation'])
function isInlineResponsesImage(part: Fields): boolean {
  return part.type === 'input_image' && typeof part.image_url === 'string'
    && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(part.image_url)
    && part.file_id === undefined
}

function responses(body: Fields): Quote | undefined {
  if (Object.keys(body).some(key => !RESPONSES.has(key)) || typeof body.model !== 'string'
    || (body.stream !== undefined && typeof body.stream !== 'boolean')
    || (body.service_tier !== undefined && body.service_tier !== 'default' && body.service_tier !== 'auto')
    || (typeof body.input !== 'string' && (!Array.isArray(body.input) || !body.input.every(item => fields(item) && (
      ((item.type === 'message' || item.type === undefined) && (typeof item.content === 'string'
        || (Array.isArray(item.content) && item.content.every(part => fields(part) && (['input_text', 'output_text'].includes(String(part.type)) || isInlineResponsesImage(part))))))
      || item.type === 'function_call' || item.type === 'reasoning' || (item.type === 'function_call_output' && typeof item.output === 'string')))))
    || (body.tools !== undefined && (!Array.isArray(body.tools) || !body.tools.every(tool => fields(tool) && tool.type === 'function')))) return undefined
  const model = meteredModel('openai', body.model)
  if (!model || model.cacheWritePerMillion === undefined || !model.longContext) return undefined
  const limit = body.max_output_tokens === undefined ? model.maxOutputTokens : body.max_output_tokens
  if (!count(limit) || !limit || limit > model.maxOutputTokens) return undefined
  const write = model.cacheWritePerMillion
  return {
    maximum: maximumCharge(model, limit),
    payload: { ...body, max_output_tokens: limit, service_tier: 'default' },
    receipt(data) {
      let result: Fields | undefined
      try { result = completed(data, body.stream === true, true) } catch { return undefined }
      if (result?.status !== 'completed' || result.model !== model.id || !fields(result.usage)
        || (result.service_tier !== undefined && result.service_tier !== 'default')) return undefined
      const { input_tokens: prompt, output_tokens: generated, total_tokens: total, input_tokens_details: details } = result.usage
      if (!fields(details)) return undefined
      const { cached_tokens: cached, cache_write_tokens: written = 0 } = details
      if (!count(prompt) || !prompt || prompt > model.contextWindow || !count(generated) || generated > limit
        || total !== prompt + generated || !count(cached) || !count(written) || cached + written > prompt) return undefined
      const rates = ratesForInput(model, prompt)
      return Math.ceil((prompt - cached - written) * rates.inputPerMillion + generated * rates.outputPerMillion
        + cached * rates.cacheReadPerMillion + written * (rates.cacheWritePerMillion ?? write))
    },
  }
}

const GEMINI = new Set(['contents', 'generationConfig', 'systemInstruction', 'tools', 'toolConfig', 'safetySettings'])
const GENERATION = new Set(['maxOutputTokens', 'candidateCount', 'temperature', 'topP', 'topK', 'stopSequences', 'thinkingConfig', 'responseMimeType', 'responseSchema', 'responseJsonSchema', 'responseModalities', 'seed'])
function isInlineGeminiImage(part: Fields): boolean {
  if (part.inlineData === undefined) return true
  return fields(part.inlineData)
    && typeof part.inlineData.mimeType === 'string' && INLINE_IMAGE_TYPES.has(part.inlineData.mimeType)
    && typeof part.inlineData.data === 'string' && part.inlineData.data.length > 0
}
function textParts(value: unknown): boolean {
  return fields(value) && Array.isArray(value.parts) && value.parts.every(part => fields(part)
    && Object.keys(part).every(key => ['text', 'inlineData', 'functionCall', 'functionResponse', 'thought', 'thoughtSignature'].includes(key))
    && isInlineGeminiImage(part)
    && (!fields(part.functionResponse) || part.functionResponse.parts === undefined))
}

function gemini(path: string, body: Fields): Quote | undefined {
  const match = /^\/v1(?:beta)?\/models\/([\w.-]+):(generateContent|streamGenerateContent)$/.exec(path)
  if (!match?.[1] || Object.keys(body).some(key => !GEMINI.has(key)) || !Array.isArray(body.contents)
    || !body.contents.every(textParts) || (body.systemInstruction !== undefined && !textParts(body.systemInstruction))
    || (body.tools !== undefined && (!Array.isArray(body.tools) || !body.tools.every(tool =>
      fields(tool) && Array.isArray(tool.functionDeclarations) && Object.keys(tool).length === 1)))) return undefined
  const model = meteredModel('google', match[1])
  if (!model || !['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'].includes(model.id)) return undefined
  const config = body.generationConfig === undefined ? {} : body.generationConfig
  if (!fields(config) || Object.keys(config).some(key => !GENERATION.has(key))
    || (config.candidateCount !== undefined && config.candidateCount !== 1)
    || (config.responseModalities !== undefined && JSON.stringify(config.responseModalities) !== '["TEXT"]')) return undefined
  const limit = config.maxOutputTokens === undefined ? model.maxOutputTokens : config.maxOutputTokens
  if (!count(limit) || !limit || limit > model.maxOutputTokens) return undefined
  const { inputPerMillion: input, outputPerMillion: output, cacheReadPerMillion: read } = model
  return {
    maximum: maximumCharge(model, limit),
    payload: { ...body, generationConfig: { ...config, maxOutputTokens: limit, candidateCount: 1 } },
    receipt(data) {
      let result: Fields | undefined
      try { result = completed(data, match[2] === 'streamGenerateContent', false) } catch { return undefined }
      if (result?.modelVersion !== model.id || !fields(result.usageMetadata) || !Array.isArray(result.candidates)
        || result.candidates.length !== 1 || !fields(result.candidates[0]) || !result.candidates[0].finishReason) return undefined
      const { promptTokenCount: prompt, cachedContentTokenCount: cached = 0, candidatesTokenCount: generated,
        thoughtsTokenCount: thoughts = 0, totalTokenCount: total } = result.usageMetadata
      if (!count(prompt) || !prompt || prompt > model.contextWindow || !count(cached) || cached > prompt || !count(generated)
        || !count(thoughts) || generated + thoughts > limit || total !== prompt + generated + thoughts) return undefined
      return Math.ceil((prompt - cached) * input + cached * read + (generated + thoughts) * output)
    },
  }
}
