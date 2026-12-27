/**
 * Stand-ins for OpenAI, Claude, Gemini and xAI. They answer with the events that the public docs describe, and they refuse
 * what the real ones refuse, so a request that only works against a lenient mock fails here too. The pages:
 *
 * - OpenAI: https://developers.openai.com/api/docs/guides/migrate-to-responses, /guides/reasoning, /guides/function-calling
 *   and https://developers.openai.com/api/reference/resources/responses/streaming-events
 * - Claude: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks and /prompt-caching
 * - Gemini: https://aistudio.google.com/docs/thought-signatures?generate-content=true
 *
 * They never contact anybody and need no real key.
 */

import { createHash } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export type Json = Record<string, any>

export interface Reply {
  /** What the model thinks before it answers. It is sealed. */
  readonly thinks?: boolean
  readonly text?: string
  readonly calls?: readonly { readonly name: string, readonly arguments: Json }[]
  readonly stop?: string
  /** Send exactly these events instead. */
  readonly events?: readonly Json[]
  /** Answer with this status and an error. */
  readonly status?: number
  readonly message?: string
}

export interface Asked { readonly path: string, readonly headers: IncomingHttpHeaders, readonly body: Json }

export interface Standin {
  readonly url: string
  readonly asked: Asked[]
  /** Why it refused a request. */
  readonly refusals: string[]
  /** Claude only: blocks of thinking that no longer fitted, and were left out. */
  readonly dropped: { count: number }
  close(): Promise<void>
}

interface Verdict { readonly status?: number, readonly refusal?: string, readonly events?: readonly Json[] }
type Handler = (asked: Asked, reply: Reply, index: number, standin: Standin) => Verdict

async function start(handle: Handler, replies: (body: Json, index: number) => Reply): Promise<Standin> {
  let index = 0
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
      const text = Buffer.concat(chunks).toString('utf8')
      const asked: Asked = { path: req.url ?? '', headers: req.headers, body: text === '' ? {} : JSON.parse(text) as Json }
      standin.asked.push(asked)
      const reply = replies(asked.body, index)
      const { status = 200, refusal, events } = reply.status === undefined ? handle(asked, reply, index, standin) : { status: reply.status, refusal: reply.message ?? 'No.' }
      index += 1
      if (events === undefined) {
        standin.refusals.push(refusal ?? '')
        res.writeHead(status === 200 ? 400 : status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: refusal } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of events) res.write(`${typeof event.type === 'string' ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`)
      res.end()
    })()
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const standin: Standin = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked: [], refusals: [], dropped: { count: 0 },
    close: () => new Promise((resolve) => { server.close(() => { resolve() }); server.closeAllConnections() }),
  }
  return standin
}

const tokensOf = (value: unknown): number => Math.ceil(JSON.stringify(value).length / 4)

// ── OpenAI and xAI ─────────────────────────────────────────────────────────

/** What a model thought before a call, or before words. Only this model wants it back: another one that steps in can't read it. */
interface Sealed { readonly model: string, readonly seal: string }

function responsesProblem({ path, body }: Asked, sealed: ReadonlyMap<string, Sealed>): string | undefined {
  const tools = (body.tools ?? []) as Json[]
  if (path === '/v1/chat/completions') {
    return tools.length > 0 && body.reasoning_effort !== 'none' ? `Function tools with reasoning_effort are not supported for ${body.model} in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.` : undefined
  }
  if (path !== '/v1/responses') return `Unknown path ${path}`
  for (const name of ['messages', 'max_tokens', 'max_completion_tokens', 'reasoning_effort', 'stream_options']) if (name in body) return `Unknown parameter: '${name}'.`
  if (body.store !== false) return 'This test wants nothing to be stored.'
  if (body.reasoning !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(body.reasoning.effort)) return 'Invalid value for reasoning.effort.'
  for (const tool of tools) {
    if (tool.type !== 'function' || typeof tool.name !== 'string') return 'Missing required parameter: tools[0].name.'
    // Strict is the default at OpenAI.
    const optional = Object.keys(tool.parameters?.properties ?? {}).filter(name => !(tool.parameters.required ?? []).includes(name))
    if (String(body.model).startsWith('gpt-') && tool.strict !== false && optional.length > 0) return `Invalid schema for function '${tool.name}': 'required' is required to include every key.`
  }
  const input = body.input as Json[]
  const turn = input.findLastIndex(item => item.role === 'user')
  let open: string[] = []
  for (const [index, item] of input.entries()) {
    if (item.type === 'function_call_output') {
      if (!open.includes(item.call_id)) return `No tool call found for function call output with call_id ${item.call_id}.`
      open = open.filter(id => id !== item.call_id)
      if (typeof item.output !== 'string' && !item.output.every((part: Json) => /^input_(?:text|image|file)$/.test(part.type))) return 'Invalid output.'
      continue
    }
    if (item.type === 'function_call') {
      open.push(item.call_id)
      if (typeof item.arguments !== 'string') return 'arguments is a string of JSON.'
      const before = input[index - 1]
      const { model, seal } = sealed.get(item.call_id) ?? {}
      if (index > turn && model === body.model && input.slice(turn + 1, index).every(other => other.encrypted_content !== seal)) return `Item '${item.call_id}' of type 'function_call' was provided without its required 'reasoning' item.`
      if (before === undefined) return 'A call comes from an answer.'
      continue
    }
    if (open.length > 0) return `No tool output found for function call ${open[0]}.`
    if (item.type === 'reasoning') {
      if (![...sealed.values()].some(({ model, seal }) => model === body.model && seal === item.encrypted_content)) return 'Could not decrypt the provided encrypted_content.'
      continue
    }
    if (!['developer', 'system', 'user', 'assistant'].includes(item.role)) return `Invalid item ${JSON.stringify(item)}`
    if (item.content === '') return 'Empty message.'
  }
  return open.length > 0 ? `No tool output found for function call ${open[0]}.` : undefined
}

function responsesEvents(body: Json, { thinks, text, calls = [], stop }: Reply, index: number, sealed: Map<string, Sealed>): Json[] {
  const events: Json[] = [{ type: 'response.created', response: { id: `resp_${index}`, status: 'in_progress', output: [] } }]
  let at = 0
  const seal = `sealed-${index}`
  if (thinks === true) {
    const item = { id: `rs_${index}`, type: 'reasoning', summary: [] }
    events.push({ type: 'response.output_item.added', output_index: at, item: { ...item, encrypted_content: 'not yet' } }, { type: 'response.output_item.done', output_index: at, item: { ...item, encrypted_content: seal } })
    at += 1
  }
  if (text !== undefined) {
    if (thinks === true) sealed.set(`msg_${index}`, { model: body.model, seal })
    events.push({ type: 'response.output_item.added', output_index: at, item: { id: `msg_${index}`, type: 'message', role: 'assistant', content: [] } })
    for (const delta of text.match(/.{1,6}/gs) ?? []) events.push({ type: 'response.output_text.delta', output_index: at, content_index: 0, delta })
    events.push({ type: 'response.output_item.done', output_index: at, item: { id: `msg_${index}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
    at += 1
  }
  for (const [number, call] of calls.entries()) {
    const item = { id: `fc_${index}_${number}`, type: 'function_call', call_id: `call_${index}_${number}`, name: call.name }
    const input = JSON.stringify(call.arguments)
    if (thinks === true) sealed.set(item.call_id, { model: body.model, seal })
    events.push({ type: 'response.output_item.added', output_index: at, item: { ...item, arguments: '' } })
    for (const delta of input.match(/.{1,9}/gs) ?? []) events.push({ type: 'response.function_call_arguments.delta', output_index: at, delta })
    events.push({ type: 'response.function_call_arguments.done', output_index: at, arguments: input }, { type: 'response.output_item.done', output_index: at, item: { ...item, arguments: input } })
    at += 1
  }
  const usage = { input_tokens: tokensOf(body), input_tokens_details: { cached_tokens: 10, cache_write_tokens: 5 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 12 } }
  events.push(stop === undefined
    ? { type: 'response.completed', response: { status: 'completed', usage } }
    : { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: stop }, usage } })
  return events
}

/** Also stands for xAI, which speaks the same. */
export function startOpenAi(replies: (body: Json, index: number) => Reply): Promise<Standin> {
  const sealed = new Map<string, Sealed>()
  return start((asked, reply, index) => {
    if (asked.headers.authorization === undefined) return { status: 401, refusal: 'Missing bearer authentication in header' }
    const refusal = responsesProblem(asked, sealed)
    if (refusal !== undefined) return { refusal }
    if (asked.path === '/v1/chat/completions') return { events: [{ choices: [{ delta: { content: reply.text ?? '' }, finish_reason: 'stop' }] }] }
    return { events: reply.events ?? responsesEvents(asked.body, reply, index, sealed) }
  }, replies)
}

// ── Claude ─────────────────────────────────────────────────────────────────

/** What a signature covers: the system prompt, the tools and all messages before the block, without the marks for the cache and without thinking. */
function prefixOf({ system, tools }: Json, before: readonly Json[]): string {
  const plain = JSON.stringify([system, tools, before.filter(block => block.type !== 'thinking')], (key, value: unknown) => key === 'cache_control' ? undefined : value)
  return createHash('sha256').update(plain).digest('hex').slice(0, 16)
}

interface Memory { readonly signatures: Set<string>, readonly known: Map<string, number> }

function claudeProblem({ headers, body }: Asked, { signatures }: Memory, dropped: { count: number }): string | undefined {
  if (body.thinking !== undefined && body.thinking.type !== 'adaptive') return `"thinking.type.${body.thinking.type}" is not supported for this model.`
  if ('temperature' in body) return '`temperature` is not supported for this model.'
  const behavior = body.thinking?.block_binding?.prefix_mismatch_behavior
  if (body.thinking?.block_binding !== undefined && !String(headers['anthropic-beta'] ?? '').split(',').includes('thinking-binding-controls-2026-08-01')) return 'thinking.adaptive.block_binding: Extra inputs are not permitted'
  if ((JSON.stringify(body).match(/"cache_control"/g) ?? []).length > 4) return 'A maximum of 4 blocks with cache_control may be provided.'
  const messages = body.messages as { role: string, content: Json[] }[]
  if (messages.at(-1)?.role !== 'user') return 'This model does not support assistant message prefill.'
  const before: Json[] = []
  let last = ''
  let open: string[] = []
  for (const { role, content } of messages) {
    if (content.length === 0) return 'messages: at least one block is required'
    for (const block of content) {
      if (block.type === 'text' && block.text.trim() === '') return 'messages: text content blocks must contain non-whitespace text'
      if (block.type === 'thinking') {
        if (block.cache_control !== undefined) return 'cache_control cannot be set for thinking blocks'
        const [prefix, previous] = String(block.signature).split('/')
        if (!signatures.has(block.signature)) return 'Invalid `signature` in `thinking` block'
        if (prefix !== prefixOf(body, before) || (last !== '' && previous !== last)) {
          if (behavior !== 'drop_block') return 'messages: this `thinking` block is bound to a different conversation'
          dropped.count += 1
          continue
        }
        last = prefix
        continue
      }
      if (block.type === 'tool_result') {
        if (!open.includes(block.tool_use_id)) return 'unexpected `tool_use_id` found in `tool_result` blocks'
        open = open.filter(id => id !== block.tool_use_id)
      }
      before.push(block)
    }
    if (role === 'user' && open.length > 0) return '`tool_use` ids were found without `tool_result` blocks immediately after'
    if (role === 'assistant') open = content.filter(block => block.type === 'tool_use').map(block => String(block.id))
  }
  return undefined
}

/** It remembers what ends at a mark, and looks back from each mark for at most twenty blocks. */
function readCache({ system = [], tools = [], messages }: Json, { known }: Memory): { read: number, written: number, rest: number } {
  const blocks = [...tools, ...system, ...(messages as Json[]).flatMap(message => message.content as Json[])] as Json[]
  const plain = blocks.map(block => JSON.stringify(block, (key, value: unknown) => key === 'cache_control' ? undefined : value))
  const sizes = plain.map(text => Math.ceil(text.length / 4))
  const upTo = (end: number): number => sizes.slice(0, end + 1).reduce((sum, size) => sum + size, 0)
  const keyOf = (end: number): string => createHash('sha256').update(plain.slice(0, end + 1).join('')).digest('hex')
  const marks = blocks.flatMap((block, index) => block.cache_control === undefined ? [] : [index])
  let read = 0
  for (const mark of marks) for (let at = mark; at > mark - 20 && at >= 0; at -= 1) if (known.has(keyOf(at))) read = Math.max(read, upTo(at))
  const written = Math.max(0, ...marks.map(upTo)) - read
  for (const mark of marks) known.set(keyOf(mark), mark)
  return { read, written, rest: upTo(blocks.length - 1) - read - written }
}

export function startClaude(replies: (body: Json, index: number) => Reply): Promise<Standin> {
  const memory: Memory = { signatures: new Set(), known: new Map() }
  return start((asked, reply, index, { dropped }) => {
    if (asked.headers['x-api-key'] === undefined) return { status: 401, refusal: 'x-api-key header is required' }
    const refusal = claudeProblem(asked, memory, dropped)
    if (refusal !== undefined) return { refusal }
    if (reply.events !== undefined) return { events: reply.events }
    const { read, written, rest } = readCache(asked.body, memory)
    const before = (asked.body.messages as Json[]).flatMap(message => message.content as Json[])
    const events: Json[] = [{ type: 'message_start', message: { usage: { input_tokens: rest, cache_read_input_tokens: read, cache_creation_input_tokens: written } } }]
    let at = 0
    const add = (block: Json, ...deltas: Json[]): void => {
      events.push({ type: 'content_block_start', index: at, content_block: block }, ...deltas.map(delta => ({ type: 'content_block_delta', index: at, delta })), { type: 'content_block_stop', index: at })
      at += 1
    }
    if (reply.thinks === true) {
      const previous = before.findLast(block => block.type === 'thinking')?.signature?.split('/')[0] ?? ''
      const signature = `${prefixOf(asked.body, before)}/${previous}`
      memory.signatures.add(signature)
      add({ type: 'thinking', thinking: '', signature: '' }, { type: 'signature_delta', signature: signature.slice(0, 7) }, { type: 'signature_delta', signature: signature.slice(7) })
    }
    if (reply.text !== undefined) add({ type: 'text', text: '' }, ...(reply.text.match(/.{1,6}/gs) ?? []).map(text => ({ type: 'text_delta', text })))
    for (const [number, call] of (reply.calls ?? []).entries()) add({ type: 'tool_use', id: `toolu_${index}_${number}`, name: call.name, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(call.arguments) })
    events.push({ type: 'message_delta', delta: { stop_reason: reply.stop ?? (reply.calls === undefined ? 'end_turn' : 'tool_use') }, usage: { output_tokens: 5 } }, { type: 'message_stop' })
    return { events }
  }, replies)
}

// ── Gemini ─────────────────────────────────────────────────────────────────

function geminiProblem({ body }: Asked, given: ReadonlySet<string>): string | undefined {
  const contents = body.contents as { role: string, parts: Json[] }[]
  // Everything but the result of a call is a new question, and with it a new turn.
  const turn = contents.findLastIndex(({ role, parts }) => role === 'user' && parts.some(part => part.functionResponse === undefined))
  let ids: string[] = []
  for (const [index, { role, parts }] of contents.entries()) {
    if (role === 'model') {
      const calls = parts.filter(part => part.functionCall !== undefined)
      ids = calls.map(part => String(part.functionCall.id))
      if (index > turn && calls.length > 0 && calls[0]?.thoughtSignature === undefined) return `Function call \`${calls[0]?.functionCall.name}\` in the ${index}. content block is missing a \`thought_signature\`.`
      for (const { thoughtSignature: signature } of parts) if (signature !== undefined && signature !== 'skip_thought_signature_validator' && !given.has(signature)) return 'Thought signature is not valid.'
      continue
    }
    const answers = parts.filter(part => part.functionResponse !== undefined).map(part => String(part.functionResponse.id))
    if (answers.length > 0 && answers.join() !== ids.join()) return 'Please ensure that the number of function response parts is equal to the number of function call parts of the function call turn.'
  }
  return undefined
}

export function startGemini(replies: (body: Json, index: number) => Reply): Promise<Standin> {
  const given = new Set<string>()
  return start((asked, reply, index) => {
    if (asked.headers['x-goog-api-key'] === undefined) return { status: 403, refusal: 'Method doesn\'t allow unregistered callers' }
    const refusal = geminiProblem(asked, given)
    if (refusal !== undefined) return { refusal }
    const signature = `c2VhbGVk${index}`
    given.add(signature)
    const send = (parts: Json[], more: Json = {}): Json => ({ candidates: [{ content: { role: 'model', parts }, ...more }], usageMetadata: { promptTokenCount: 40, cachedContentTokenCount: 8, candidatesTokenCount: 3, thoughtsTokenCount: 4 } })
    const calls = (reply.calls ?? []).map((call, number) => ({ functionCall: { id: `fn${index}${number}`, name: call.name, args: call.arguments }, ...(number === 0 ? { thoughtSignature: signature } : {}) }))
    return { events: [
      ...(reply.text === undefined ? [] : [send([{ text: reply.text }])]),
      calls.length > 0 ? send(calls, { finishReason: reply.stop ?? 'STOP' }) : send([{ text: '', thoughtSignature: signature }], { finishReason: reply.stop ?? 'STOP' }),
    ] }
  }, replies)
}
