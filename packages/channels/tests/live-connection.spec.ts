import { describe, expect, it } from 'vitest'
import { Backoff } from '../src/live-connection.ts'

describe('coming back', () => {
  it('waits longer after each failure, up to five minutes, and begins again after a success', () => {
    const backoff = new Backoff(2000)
    const waits = Array.from({ length: 12 }, () => backoff.next())
    for (const [at, wait] of waits.entries()) {
      const middle = Math.min(300_000, 2000 * 2 ** at)
      expect(wait).toBeGreaterThanOrEqual(middle * 0.8)
      expect(wait).toBeLessThanOrEqual(middle * 1.2)
    }
    backoff.reset()
    expect(backoff.next()).toBeLessThan(2500)
  })
})
