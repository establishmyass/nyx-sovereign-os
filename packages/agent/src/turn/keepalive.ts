/**
 * Best-effort Anthropic ephemeral prompt-cache keepalive during long-running tool calls.
 * When a tool runs past 4 minutes on an Anthropic route with a large cached prefix, a 1-token
 * refresh prevents the 5-minute TTL from expiring and avoids paying full input rewrite cost.
 * @module @nyx-os/agent/turn/keepalive
 */

import type { AgentParts } from '../parts.ts'
import type { Turn } from './turn.ts'

export const CACHE_KEEPALIVE_MS = 240_000
export const CACHE_KEEPALIVE_MIN_TOKENS = 4_000
const DEFAULT_MAX_PINGS = 3

export interface CacheKeepaliveOptions {
  readonly intervalMs?: number
  readonly minTokens?: number
  readonly maxPings?: number
}

/**
 * Start a background keepalive timer for the duration of a tool step.
 * Always call the returned disposer as soon as the step finishes.
 */
export function startCacheKeepalive(
  parts: AgentParts,
  turn: Turn,
  options: CacheKeepaliveOptions = {},
): () => void {
  if (parts.settings?.get('promptCacheKeepalive') === false) return () => undefined
  const base = turn.meter.lastRequest
  if (!base || !/^(?:anthropic|openrouter\/anthropic)\//.test(turn.routeUsed)) return () => undefined
  const minTokens = options.minTokens ?? CACHE_KEEPALIVE_MIN_TOKENS
  const prefixTokens = Math.max(turn.meter.lastContextTokens, turn.meter.lastCacheTokens)
  if (prefixTokens < minTokens) return () => undefined

  const intervalMs = Math.max(10, options.intervalMs ?? CACHE_KEEPALIVE_MS)
  const maxPings = Math.max(1, options.maxPings ?? DEFAULT_MAX_PINGS)
  let stopped = false
  let pings = 0
  let inFlight: AbortController | undefined
  let timer: NodeJS.Timeout | undefined

  const schedule = (): void => {
    if (stopped || pings >= maxPings || turn.signal.aborted) return
    timer = setTimeout(() => {
      timer = undefined
      void ping()
    }, intervalMs)
    timer.unref?.()
  }

  const ping = async (): Promise<void> => {
    if (stopped || turn.signal.aborted || pings >= maxPings) return
    if (turn.route.mayDispatch?.() === false || parts.router?.isUsedUp() === true) {
      stopped = true
      return
    }
    pings += 1
    inFlight = new AbortController()
    const signal = AbortSignal.any([turn.signal, inFlight.signal])
    try {
      const { fallbackRoute: _dropFallback, ...requestBase } = base
      await parts.llm.complete({
        ...requestBase,
        route: turn.routeUsed,
        maxTokens: 1,
        maxBilledOutputTokens: 1,
        purpose: 'auxiliary',
        enablePromptCaching: true,
        maxRetries: 0,
        signal,
      })
    } catch {
      // Keepalive is strictly best-effort; stop further pings on failure without disturbing tools.
      stopped = true
      return
    } finally {
      inFlight = undefined
    }
    schedule()
  }

  schedule()

  return () => {
    stopped = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    inFlight?.abort()
  }
}
