/**
 * Sends a request to a provider and reads the answer line by line. It is the same for all drivers: how long she waits
 * for a provider that says nothing, and what she says when the connection fails.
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

export interface OpenStream {
  readonly response: Response
  /** The data lines of the answer. */
  lines(): AsyncGenerator<string, void>
  /** The whole answer, when it isn't a stream. */
  text(): Promise<string>
}

/** @throws LlmHttpError for everything that goes wrong, unless the owner stopped it. */
export async function openStream(endpoint: ResolvedEndpoint, req: LlmStreamRequest, url: string, headers: Record<string, string>, payload: Record<string, unknown>): Promise<OpenStream> {
  const { provider, model } = endpoint
  const limits = { first: req.patienceMs ?? FIRST_SIGN_MS, next: req.patienceMs ?? NEXT_SIGN_MS }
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
  try {
    response = await fetchWithRetry(url, { method: 'POST', headers, body: JSON.stringify(payload), signal }, { maxRetries: req.maxRetries, signal, fetchFn: endpoint.fetchFn })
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
    async* lines() {
      try {
        yield* iterateSseData(body, signal, () => { waitFor(limits.next) })
      } catch (error) {
        throw explain(error, 502)
      } finally {
        clearTimeout(timer)
      }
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
