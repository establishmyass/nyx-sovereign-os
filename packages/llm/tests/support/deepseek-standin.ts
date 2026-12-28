/**
 * Stand-in for the DeepSeek chat API, used by the tests and by hand.
 *
 * It answers `POST /chat/completions` the way the public docs describe: server-sent chunks with
 * `reasoning_content`, `content` and `tool_calls` deltas, a usage chunk and `[DONE]`. It also refuses what
 * the real API refuses, so a request that only works against a lenient mock fails here too.
 *
 * Two ways to answer:
 * - `replies`: a list (or function) of scripted replies, for automated tests.
 * - `queueDir`: each request is written to `<n>.request.json`, and the reply is read from `<n>.reply.json`
 *   once somebody writes that file. Run this file directly for that mode:
 *   `node packages/llm/tests/support/deepseek-standin.ts --queue /tmp/queue --port 4010`
 *
 * It never contacts DeepSeek and needs no real key.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'

export interface StandinToolCall {
  readonly id?: string
  readonly name: string
  /** An object is sent as JSON. A string is sent as it is, so a test can send broken JSON. */
  readonly arguments: Record<string, unknown> | string
}

export interface StandinReply {
  readonly reasoning?: string
  readonly content?: string
  readonly toolCalls?: readonly StandinToolCall[]
  readonly finishReason?: string
  /** Answer with this HTTP status and an error body instead of a stream. */
  readonly status?: number
  readonly errorMessage?: string
  /** Wait before the first byte, and between chunks. */
  readonly delayMs?: number
  readonly chunkDelayMs?: number
  readonly chunkSize?: number
  /** Drop the connection after this many chunks, as a network failure would. */
  readonly dropAfterChunks?: number
  /** Keep the stream open after a partial reply until the client disconnects. */
  readonly holdAfterChunks?: number
}

export interface StandinMessage {
  readonly role: string
  readonly content?: unknown
  readonly reasoning_content?: unknown
  readonly tool_calls?: readonly { readonly id: string; readonly function: { readonly name: string; readonly arguments: string } }[]
  readonly tool_call_id?: string
}

export interface StandinRequest {
  readonly model: string
  readonly messages: readonly StandinMessage[]
  readonly tools?: readonly { readonly type: string; readonly function: { readonly name: string; readonly description?: string; readonly parameters?: unknown } }[]
  readonly stream?: boolean
  readonly stream_options?: { readonly include_usage?: boolean }
  readonly reasoning_effort?: string
  readonly [key: string]: unknown
}

export type StandinResponder = (req: StandinRequest, index: number) => StandinReply | Promise<StandinReply>

export interface DeepSeekStandin {
  readonly server: Server
  readonly baseUrl: string
  readonly requests: StandinRequest[]
  /** Requests that the stand-in refused, with the reason. */
  readonly refusals: { status: number; message: string }[]
  /** Answers that nobody read to the end: which request, and how many pieces went out until then. */
  readonly leftEarly: { index: number; pieces: number }[]
  close(): Promise<void>
}

const MODELS = ['deepseek-flash', 'deepseek-v4-pro']
const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/

/** Return why the real API would refuse this request, or `undefined` when it is acceptable. */
export function findRequestProblem(req: StandinRequest): string | undefined {
  if (!MODELS.includes(req.model)) return `Model Not Exist: ${String(req.model)}`
  if (!Array.isArray(req.messages) || req.messages.length === 0) return 'messages must not be empty'
  if (req.stream_options !== undefined && req.stream !== true) return 'stream_options requires stream=true'
  const tools = req.tools ?? []
  const names = new Set<string>()
  for (const tool of tools) {
    const name = tool.function?.name ?? ''
    if (!TOOL_NAME.test(name)) return `Invalid tool name: ${name}`
    if (names.has(name)) return `Tool names must be unique: ${name}`
    names.add(name)
  }
  let open = new Set<string>()
  for (const [index, msg] of req.messages.entries()) {
    if (msg.role === 'tool') {
      if (msg.tool_call_id === undefined || !open.delete(msg.tool_call_id)) {
        return `messages[${index}]: role 'tool' must follow a message with matching tool_calls`
      }
      continue
    }
    if (open.size > 0) return `messages[${index}]: tool_calls without a tool message for each tool_call_id`
    if (msg.role === 'assistant') {
      if (tools.length > 0 && typeof msg.reasoning_content !== 'string') {
        return `messages[${index}]: reasoning_content in thinking mode must be passed back to the API`
      }
      const calls: NonNullable<StandinMessage['tool_calls']> = msg.tool_calls ?? []
      open = new Set(calls.map(call => call.id))
      for (const call of calls) {
        try {
          JSON.parse(call.function.arguments)
        } catch {
          return `messages[${index}]: tool call arguments are not valid JSON`
        }
      }
    }
  }
  if (open.size > 0) return 'tool_calls without a tool message for each tool_call_id'
  return undefined
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function pieces(text: string, size: number): string[] {
  const chars = [...text]
  const out: string[] = []
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''))
  return out
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString('utf8')
}

function sendError(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message, type: 'invalid_request_error', param: null, code: 'invalid_request_error' } }))
}

async function streamReply(res: ServerResponse, req: StandinRequest, reply: StandinReply, index: number, leftEarly: DeepSeekStandin['leftEarly']): Promise<void> {
  const size = Math.max(1, reply.chunkSize ?? 24)
  const base = { id: `standin-${index}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: req.model, system_fingerprint: 'standin' }
  const deltas: Record<string, unknown>[] = [{ role: 'assistant', content: null, reasoning_content: '' }]
  for (const part of pieces(reply.reasoning ?? '', size)) deltas.push({ content: null, reasoning_content: part })
  for (const part of pieces(reply.content ?? '', size)) deltas.push({ content: part, reasoning_content: null })
  for (const [i, call] of (reply.toolCalls ?? []).entries()) {
    const id = call.id ?? `call_${index}_${i}`
    const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments)
    deltas.push({ tool_calls: [{ index: i, id, type: 'function', function: { name: call.name, arguments: '' } }] })
    for (const part of pieces(args, size)) deltas.push({ tool_calls: [{ index: i, function: { arguments: part } }] })
  }

  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  res.flushHeaders()
  for (const [i, delta] of deltas.entries()) {
    if (res.destroyed) {
      leftEarly.push({ index, pieces: i })
      return
    }
    if (reply.dropAfterChunks !== undefined && i >= reply.dropAfterChunks) {
      res.destroy()
      return
    }
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, logprobs: null, finish_reason: null }], usage: null })}\n\n`)
    if (reply.holdAfterChunks === i + 1) {
      // The client must close this response. Do not send a finish event or race a wall clock.
      await new Promise<void>(resolve => { res.once('close', resolve) })
      leftEarly.push({ index, pieces: i + 1 })
      return
    }
    if (reply.chunkDelayMs !== undefined) await sleep(reply.chunkDelayMs)
  }
  const promptTokens = Math.ceil(JSON.stringify(req.messages).length / 4)
  const completionTokens = Math.ceil(((reply.reasoning ?? '').length + (reply.content ?? '').length) / 4) + 1
  res.write(`data: ${JSON.stringify({
    ...base,
    choices: [{
      index: 0,
      delta: { content: '', reasoning_content: null },
      logprobs: null,
      finish_reason: reply.finishReason ?? ((reply.toolCalls ?? []).length > 0 ? 'tool_calls' : 'stop'),
    }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      prompt_tokens_details: { cached_tokens: 0 },
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: promptTokens,
    },
  })}\n\n`)
  res.end('data: [DONE]\n\n')
}

async function waitForReplyFile(dir: string, index: number, req: StandinRequest, res: ServerResponse): Promise<StandinReply | undefined> {
  const name = String(index).padStart(3, '0')
  const replyPath = join(dir, `${name}.reply.json`)
  const requestPath = join(dir, `${name}.request.json`)
  writeFileSync(`${requestPath}.tmp`, JSON.stringify(req, null, 2))
  renameSync(`${requestPath}.tmp`, requestPath)
  while (!res.destroyed) {
    if (existsSync(replyPath)) {
      try {
        return JSON.parse(readFileSync(replyPath, 'utf8')) as StandinReply
      } catch {
        // The file is still being written. Read it again shortly.
      }
    }
    await sleep(150)
  }
  return undefined
}

/** Start the stand-in on 127.0.0.1. Stop it with `close()`. */
export async function startDeepSeekStandin(options: {
  readonly replies?: readonly StandinReply[] | StandinResponder
  readonly queueDir?: string
  readonly port?: number
  /** Where it listens. 127.0.0.1 unless something in a container has to reach it. */
  readonly host?: string
  readonly apiKey?: string
}): Promise<DeepSeekStandin> {
  const apiKey = options.apiKey ?? 'standin-key'
  const requests: StandinRequest[] = []
  const refusals: { status: number; message: string }[] = []
  const leftEarly: DeepSeekStandin['leftEarly'] = []
  if (options.queueDir !== undefined) mkdirSync(options.queueDir, { recursive: true })

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const refuse = (status: number, message: string): void => {
      refusals.push({ status, message })
      sendError(res, status, message)
    }
    const raw = await readBody(req)
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      refuse(401, 'Authentication Fails (auth header format should be Bearer sk-...)')
      return
    }
    const path = (req.url ?? '/').replace(/^\/v1/, '')
    if (req.method === 'GET' && path === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: MODELS.map(id => ({ id, object: 'model', owned_by: 'deepseek' })) }))
      return
    }
    if (req.method !== 'POST' || path !== '/chat/completions') {
      refuse(404, 'Not Found')
      return
    }
    let body: StandinRequest
    try {
      body = JSON.parse(raw) as StandinRequest
    } catch {
      refuse(400, 'Failed to parse the request body as JSON')
      return
    }
    const problem = findRequestProblem(body)
    if (problem !== undefined) {
      refuse(400, problem)
      return
    }
    const index = requests.push(body) - 1
    const reply = options.queueDir !== undefined
      ? await waitForReplyFile(options.queueDir, index, body, res)
      : (typeof options.replies === 'function' ? await options.replies(body, index) : options.replies?.[index])
    if (res.destroyed) return
    if (reply === undefined) {
      refuse(500, `The stand-in has no reply for request ${index}`)
      return
    }
    if (reply.delayMs !== undefined) await sleep(reply.delayMs)
    if (reply.status !== undefined) {
      refuse(reply.status, reply.errorMessage ?? `Scripted HTTP ${reply.status}`)
      return
    }
    await streamReply(res, body, reply, index, leftEarly)
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => { res.destroy() })
  })
  await new Promise<void>(resolve => server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => { resolve() }))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    refusals,
    leftEarly,
    close: () => new Promise<void>((resolve) => {
      server.close(() => { resolve() })
      server.closeAllConnections()
    }),
  }
}

if (import.meta.main) {
  const flag = (name: string): string | undefined => {
    const i = process.argv.indexOf(name)
    return i >= 0 ? process.argv[i + 1] : undefined
  }
  const queueDir = flag('--queue')
  if (queueDir === undefined) {
    console.error('Usage: node deepseek-standin.ts --queue <dir> [--port 4010]')
    process.exit(1)
  }
  const running = await startDeepSeekStandin({ queueDir, port: Number(flag('--port') ?? '4010') })
  console.log(`DeepSeek stand-in: ${running.baseUrl} (key: standin-key), queue: ${queueDir}`)
}
