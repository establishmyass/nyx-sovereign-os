/**
 * Zero-dependency HTTP retry helper with jittered exponential backoff and `Retry-After` support.
 * Honors `AbortSignal` immediately so operator Hard Stop never stalls or retries.
 * @module @nyx-os/llm/retry
 */

import { InferenceBlocked } from './data-policy.ts'

export const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504, 529])

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      cleanup()
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'))
    }
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined
  const seconds = Number(headerVal.trim())
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(5_000, Math.round(seconds * 1000))
  }
  return undefined
}

/** Where an answer sends the request on to, or `undefined` when it is a real answer. Following it would hand the key and the conversation to whoever runs that address. */
export function movedTo(url: string, { status, headers }: Response): string | undefined {
  if (status < 300 || status >= 400) return undefined
  const location = headers.get('location') ?? ''
  return URL.canParse(location, url) ? new URL(location, url).origin : 'an address that it doesn\'t name'
}

/** It never follows a redirect: see {@link movedTo}. */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: {
    readonly maxRetries?: number | undefined
    readonly baseDelayMs?: number | undefined
    readonly signal?: AbortSignal | undefined
    readonly fetchFn?: typeof fetch | undefined
  } = {},
): Promise<Response> {
  const maxRetries = Math.max(0, Math.min(5, Math.floor(options.maxRetries ?? 2)))
  const baseDelayMs = Math.max(10, options.baseDelayMs ?? 300)
  const fetchFn = options.fetchFn ?? fetch
  const signal = options.signal

  let lastError: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
    }
    try {
      const res = await fetchFn(url, { ...init, redirect: 'manual' })
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
      }
      if (res.ok || !RETRYABLE_HTTP_STATUSES.has(res.status) || attempt === maxRetries) {
        return res
      }
      const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'))
      await res.text().catch(() => '')
      const backoff = retryAfterMs ?? Math.min(4_000, baseDelayMs * (2 ** attempt) + Math.floor(Math.random() * 100))
      await sleepWithSignal(backoff, signal)
    } catch (error) {
      if (error instanceof InferenceBlocked) throw error
      lastError = error
      if (signal?.aborted || attempt === maxRetries) {
        throw error
      }
      const backoff = Math.min(4_000, baseDelayMs * (2 ** attempt) + Math.floor(Math.random() * 100))
      await sleepWithSignal(backoff, signal)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}
