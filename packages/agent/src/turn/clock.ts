/**
 * How long she has worked on something. The time in which she waits for the owner doesn't count, so a question that
 * stays open overnight never makes a long job fail.
 *
 * Parts adapted from Alma, MIT, Copyright (c) 2025-2026 yetone. See NOTICE.
 * @module @nyx-os/agent/turn/clock
 */

/** How often a clock that ran out during a wait looks again. */
const LOOK_AGAIN_MS = 30_000

export class WorkClock {
  private readonly startedAt: number
  private readonly now: () => number
  private open = 0
  private since = 0
  private waited = 0

  /** The clock stands still while the computer sleeps. */
  constructor(now: () => number = () => performance.now()) {
    this.now = now
    this.startedAt = now()
  }

  get isWaiting(): boolean {
    return this.open > 0
  }

  get workedMs(): number {
    const now = this.now()
    return now - this.startedAt - this.waited - (this.open > 0 ? now - this.since : 0)
  }

  /** She waits for the owner from now on. Call what comes back when that is over. Several waits at once count once. */
  wait(): () => void {
    if (this.open === 0) this.since = this.now()
    this.open += 1
    let isOver = false
    return () => {
      if (isOver) return
      isOver = true
      this.open -= 1
      if (this.open === 0) this.waited += this.now() - this.since
    }
  }

  /** Do something once she has worked for so long. What comes back calls it off. */
  after(workMs: number, act: () => void, lookAgainMs: number = LOOK_AGAIN_MS): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined
    const look = (): void => {
      const left = workMs - this.workedMs
      if (left <= 0 && !this.isWaiting) {
        act()
        return
      }
      const pause = this.isWaiting ? Math.max(left, Math.min(lookAgainMs, workMs)) : left
      // A longer timer would start at once.
      timer = setTimeout(look, Math.min(Math.max(1, pause), 2 ** 31 - 1))
      timer.unref?.()
    }
    look()
    return () => { clearTimeout(timer) }
  }
}
