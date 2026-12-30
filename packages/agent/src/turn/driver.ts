/** Model-independent execution. Only a failed read with no events can be repeated.
 * A turn adapter owns persistence, authority, tool dispatch and how idle work wakes.
 * @module @nyx-os/agent/turn/driver
 */
import { setTimeout as wait } from 'node:timers/promises'

type Next = 'step' | 'settle' | 'done'
export interface TurnDriver<Request, Reply> {
  signal: AbortSignal
  restore?(): Promise<boolean>
  prepare(): Promise<Request>
  read(request: Request, received: () => void): Promise<Reply>
  commit(reply: Reply): Promise<boolean>
  settle(fresh: boolean): Promise<Next>
  disconnected?(attempt: number): void
}

// HTTP retries, fallback, billing and permission checks stay in the LLM layer.
// A dropped stream between HTTP headers and the first event is different.
function dropped(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const code = (err as NodeJS.ErrnoException).code ?? (err.cause as NodeJS.ErrnoException | undefined)?.code
  return code !== undefined && ['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(code)
}

export async function driveTurn<Q, A>(adapter: TurnDriver<Q, A>): Promise<void> {
  const { signal } = adapter
  signal.throwIfAborted()
  let next: Next = await adapter.restore?.() ? 'settle' : 'step'
  let fresh = false
  while (next !== 'done') {
    signal.throwIfAborted()
    if (next === 'settle') {
      next = await adapter.settle(fresh)
      fresh = false
      continue
    }
    const request = await adapter.prepare()
    let received = false
    let reply: A
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      try {
        reply = await adapter.read(request, () => { received = true })
        break
      } catch (error) {
        if (received || signal.aborted || attempt >= 2 || !dropped(error)) throw error
        adapter.disconnected?.(attempt + 1)
        await wait(250 * 2 ** attempt + Math.random() * 100, undefined, { signal })
      }
    }
    signal.throwIfAborted()
    next = await adapter.commit(reply) ? 'settle' : 'step'
    fresh = true
  }
}
