/**
 * Shared request, timeout and stream framing for the native model protocols.
 * @module @nyx-os/llm/drivers/request
 */

import { InferenceBlocked } from '../data-policy.ts'
import { fetchWithRetry, movedTo } from '../retry.ts'
import { iterateSseData } from '../sse.ts'
import { LlmHttpError, type LlmStreamRequest, type LlmUsage, type ResolvedEndpoint } from '../types.ts'

/** Until the provider begins to answer. It says at once that the request came, even if the model then thinks for long. */
const FIRST_SIGN_MS = 120_000
/** Between two signs of life. Most providers send some while the model thinks, but not all of them. */
const NEXT_SIGN_MS = 300_000

/** Most models think before they answer, and the providers count that towards the limit. So the limit gets room for it. */
const ROOM_TO_THINK = 8000

/** Gateways may already include the API version. Discovery and streaming must agree. */
export function versionedBase(baseUrl: string, version: 'v1' | 'v1beta'): string {
  const base = baseUrl.replace(/\/+$/, '')
  return base.endsWith(`/${version}`) ? base : `${base}/${version}`
}

/** Both OpenAI wire formats include reads and writes in the prompt total. Count each token once. */
export function splitUsage(prompt: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0): LlmUsage {
  const inputTokens = Math.max(0, prompt - cacheReadTokens - cacheWriteTokens)
  return { inputTokens, outputTokens, cacheReadTokens, ...(cacheWriteTokens === 0 ? {} : { cacheWriteTokens }) }
}

export function answerLimit({ baseUrl }: ResolvedEndpoint, { maxTokens, maxBilledOutputTokens }: LlmStreamRequest): number | undefined {
  const wanted = maxTokens === undefined || !/^https:\/\//i.test(baseUrl) ? maxTokens : maxTokens + ROOM_TO_THINK
  return maxBilledOutputTokens === undefined ? wanted : Math.min(wanted ?? maxBilledOutputTokens, maxBilledOutputTokens)
}

const reasonOf = (error: unknown): string => error instanceof Error ? error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message : String(error)

type Packet = Record<string, unknown> | '[DONE]'

/** A broken amount, argument or verdict must never disappear behind a later successful finish. */
function packet(source: string): Packet | undefined {
  if (source === '[DONE]') return source
  try {
    const value: unknown = JSON.parse(source)
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // Never include provider data (which can contain private text) in a parse error.
  }
  return undefined
}

function* packets(source: string, endpoint: ResolvedEndpoint): Generator<Packet> {
  const event = packet(source)
  if (event !== undefined) {
    yield event
    return
  }
  // A few compatible servers skip blank separators. Accept that form only when every line is a
  // complete object on its own and a terminator, if present, comes last.
  if (source.includes('\n')) {
    const lines = source.split('\n').map(line => packet(line.trim()))
    if (lines.every((line, i) => line !== undefined && (line !== '[DONE]' || i === lines.length - 1))) {
      yield* lines as Packet[]
      return
    }
  }
  throw new LlmHttpError(endpoint.provider, endpoint.model, 502, 'The stream broke off or contained an invalid event.')
}

export interface OpenStream {
  readonly response: Response
  events(): AsyncGenerator<Packet, void>
  /** The whole answer, when it isn't a stream. */
  text(): Promise<string>
}

/** @throws LlmHttpError for everything that goes wrong, unless the owner stopped it. */
export async function openStream(endpoint: ResolvedEndpoint, req: LlmStreamRequest, url: string, headers: Record<string, string>, payload: Record<string, unknown>): Promise<OpenStream> {
  const { provider, model } = endpoint
  // At maximum effort some providers wait until reasoning is over to send even the headers.
  // Keep explicit deadlines and the caller's abort signal in charge.
  const first = req.reasoningEffort === 'max' ? NEXT_SIGN_MS : FIRST_SIGN_MS
  const limits = { first: req.patienceMs ?? first, next: req.patienceMs ?? NEXT_SIGN_MS }
  // A model at home may need minutes to read a long conversation, and says nothing until then.
  const isAtHome = !/^https:\/\//i.test(endpoint.baseUrl) && req.patienceMs === undefined
  const quiet = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const waitFor = (ms: number): void => {
    clearTimeout(timer)
    if (isAtHome) return
    timer = setTimeout(() => { quiet.abort(new LlmHttpError(provider, model, 408, `No sign of life for ${Math.round(ms / 1000)} seconds.`)) }, ms)
    timer.unref?.()
  }
  const signal = req.signal === undefined ? quiet.signal : AbortSignal.any([req.signal, quiet.signal])
  const explain = (error: unknown, status: number): unknown => {
    if (error instanceof InferenceBlocked) return error
    if (quiet.signal.aborted && req.signal?.aborted !== true) return quiet.signal.reason
    return req.signal?.aborted === true || error instanceof LlmHttpError ? error : new LlmHttpError(provider, model, status, reasonOf(error))
  }

  waitFor(limits.first)
  let response: Response
  let attempts = 0
  const fetchFn: typeof fetch = (input, init) => {
    attempts++
    return (endpoint.fetchFn ?? fetch)(input, init)
  }
  try {
    response = await fetchWithRetry(url, { method: 'POST', headers, body: JSON.stringify(payload), signal }, { maxRetries: req.maxRetries, signal, fetchFn })
    const elsewhere = movedTo(url, response)
    if (elsewhere !== undefined) throw new LlmHttpError(provider, model, response.status, `moved to ${elsewhere}`)
    if (!response.ok || response.body === null) throw new LlmHttpError(provider, model, response.status, await response.text().catch(() => ''))
  } catch (error) {
    clearTimeout(timer)
    throw explain(error, 0)
  }
  const { body } = response
  waitFor(limits.next)
  return {
    response,
    async* events() {
      let received = false
      try {
        for await (const data of iterateSseData(body, signal, () => { received = true; waitFor(limits.next) })) {
          yield* packets(data, endpoint)
        }
        if (received) return
      } catch (error) {
        if (received || signal.aborted || error instanceof InferenceBlocked || error instanceof LlmHttpError) throw explain(error, 502)
      } finally {
        clearTimeout(timer)
      }
      // A connection can die just after the HTTP headers. Reopen once only before the first
      // byte, inside the original retry allowance and via the same checked transport.
      if (attempts !== 1 || (req.maxRetries ?? 1) < 1 || req.maxBilledOutputTokens !== undefined ||
        (req.fallbackRoute !== undefined && req.fallbackRoute !== req.route)) throw cutOff(endpoint)
      signal.throwIfAborted()
      const again = await openStream(endpoint, { ...req, maxRetries: 0 }, url, headers, payload)
      yield* again.events()
    },
    async text() {
      try {
        return await response.text().catch(() => '')
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** The answer stopped before its end. */
export const cutOff = ({ provider, model }: ResolvedEndpoint): LlmHttpError => new LlmHttpError(provider, model, 502, 'The connection closed before the answer was finished.')

/** Read the arguments of a tool call. A model that was cut off sends half of them, and such a call must not run. */
export function readArguments(source: string): { readonly arguments: Record<string, unknown>, readonly argumentsError?: string } {
  try {
    const parsed: unknown = source.trim() === '' ? {} : JSON.parse(source)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return { arguments: parsed as Record<string, unknown> }
  } catch {
    // Said below.
  }
  return { arguments: {}, argumentsError: 'The arguments were not a complete JSON object.' }
}
