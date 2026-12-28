/**
 * A line to a chat app that stays open: it signs in, notices when the other side is gone, and comes back, more slowly
 * after each failure. Where the app refuses her for good, it stops and keeps the reason for the owner.
 * @module @nyx-os/channels/live-connection
 */

import { ChatProblem } from './chat.ts'

const LONGEST_MS = 5 * 60_000
const TO_OPEN_MS = 15_000
/** A line that stood this long was a good one, so the next failure counts as the first. */
const GOOD_MS = 60_000

/** 2, 4, 8 seconds and so on, up to five minutes, and never at the same moment as everybody else. */
export class Backoff {
  private tries = 0
  private readonly firstMs: number
  constructor(firstMs: number = 2000) { this.firstMs = firstMs }
  next(): number {
    const wait = Math.min(LONGEST_MS, this.firstMs * 2 ** this.tries)
    this.tries = Math.min(this.tries + 1, 20)
    return wait * (0.8 + Math.random() * 0.4)
  }
  reset(): void { this.tries = 0 }
}

export abstract class LiveConnection {
  state: 'connecting' | 'ready' | 'refused' = 'connecting'
  /** Why it isn't ready, for the owner. */
  problem = ''
  private socket: WebSocket | undefined
  private isStopped = false
  private readyAt = 0
  private isAlive = true
  private retry: ReturnType<typeof setTimeout> | undefined
  private beat: ReturnType<typeof setInterval> | undefined
  private readonly backoff: Backoff
  private readonly waiting = new Set<(error?: ChatProblem) => void>()

  constructor(firstRetryMs?: number) { this.backoff = new Backoff(firstRetryMs) }

  /** Open the line. A {@link ChatProblem} says why it can't. */
  protected abstract dial(): Promise<WebSocket>
  protected abstract hear(data: string | Buffer): void
  /** The line is open. */
  protected opened(): void {}
  /** The line is gone, whoever ended it. */
  protected lost(): void {}
  /** The other side closed it, or never opened it. */
  protected whyClosed(_code: number, _wasOpen: boolean): ChatProblem | undefined | Promise<ChatProblem | undefined> { return undefined }

  start(): void { void this.open() }

  stop(): void {
    this.isStopped = true
    clearTimeout(this.retry)
    this.hangUp()
    this.settle(new ChatProblem('It was ended.'))
  }

  /** Wait until she is signed in. It fails with the first problem. */
  async untilReady(ms: number): Promise<void> {
    if (this.state === 'ready') return
    if (this.problem !== '') throw new ChatProblem(this.problem, { isFinal: this.state === 'refused' })
    await new Promise<void>((resolve, reject) => {
      const done = (error?: ChatProblem): void => { clearTimeout(timer); this.waiting.delete(done); if (error === undefined) resolve(); else reject(error) }
      const timer = setTimeout(() => { done(new ChatProblem('There was no answer in time. Try it once more.')) }, ms)
      this.waiting.add(done)
    })
  }

  protected send(data: string | Uint8Array): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    this.socket.send(data as string)
    return true
  }

  protected ready(): void {
    this.state = 'ready'
    this.problem = ''
    this.readyAt = Date.now()
    this.settle()
  }

  /** Only the owner can change something about this, so she stops knocking. */
  protected refuse(words: string): void {
    this.state = 'refused'
    this.problem = words
    this.hangUp()
    this.settle(new ChatProblem(words, { isFinal: true }))
  }

  /** Say something from time to time that the other side answers. When nothing at all came since the last time, the line is dead. */
  protected keepAlive(everyMs: number, say: () => void): void {
    clearInterval(this.beat)
    this.isAlive = true
    this.beat = setInterval(() => {
      if (!this.isAlive) { this.drop(); return }
      this.isAlive = false
      say()
    }, everyMs)
    this.beat.unref?.()
  }

  /** End this line and open a new one. */
  protected drop(): void {
    this.hangUp()
    this.again(new ChatProblem('The connection was lost. Nyx will reconnect automatically.'))
  }

  private async open(): Promise<void> {
    if (this.isStopped) return
    let socket: WebSocket
    try {
      socket = await this.dial()
    } catch (error) {
      if (error instanceof ChatProblem && error.isFinal) this.refuse(error.message)
      else this.again(error instanceof ChatProblem ? error : new ChatProblem('Your server can\'t reach it right now. Nyx will retry automatically.'))
      return
    }
    if (this.isStopped) { socket.close(); return }
    this.socket = socket
    socket.binaryType = 'arraybuffer'
    let wasOpen = false
    const ended = (code: number): void => {
      clearTimeout(limit)
      if (this.socket !== socket) return
      this.hangUp()
      void this.closed(code, wasOpen)
    }
    const limit = setTimeout(() => { ended(1006) }, TO_OPEN_MS)
    limit.unref?.()
    socket.addEventListener('open', () => { wasOpen = true; clearTimeout(limit); if (this.socket === socket) this.opened() })
    socket.addEventListener('message', ({ data }: { data: unknown }) => {
      if (this.socket !== socket) return
      this.isAlive = true
      // Anybody can write to a bot. Nothing that comes in may end the app.
      try { this.hear(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer)) } catch { /* An event that nobody can read. */ }
    })
    // A line that never opened doesn't always say that it is closed.
    socket.addEventListener('error', () => { if (!wasOpen) ended(1006) })
    socket.addEventListener('close', ({ code }) => { ended(code) })
    // It may have failed before anybody listened.
    if (socket.readyState > WebSocket.OPEN) ended(1006)
  }

  private async closed(code: number, wasOpen: boolean): Promise<void> {
    const problem = await this.whyClosed(code, wasOpen)
    if (this.isStopped) return
    if (problem?.isFinal === true) this.refuse(problem.message)
    else this.again(problem ?? new ChatProblem('The connection was lost. Nyx will reconnect automatically.'))
  }

  private hangUp(): void {
    clearInterval(this.beat)
    const socket = this.socket
    this.socket = undefined
    socket?.close()
    if (socket !== undefined) this.lost()
  }

  private again(problem: ChatProblem): void {
    if (this.isStopped) return
    if (this.readyAt !== 0 && Date.now() - this.readyAt > GOOD_MS) this.backoff.reset()
    this.readyAt = 0
    this.state = 'connecting'
    this.problem = problem.message
    this.settle(problem)
    clearTimeout(this.retry)
    this.retry = setTimeout(() => { void this.open() }, Math.max(this.backoff.next(), problem.waitMs ?? 0))
    this.retry.unref?.()
  }

  private settle(error?: ChatProblem): void { for (const done of this.waiting) done(error) }
}
