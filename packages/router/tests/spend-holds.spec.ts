import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ModelUsageLedger } from '../src/ledger.ts'

it('holds one budget across callers and midnight, including a crash before the goal sees a settlement', () => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-bills-'))
  const path = join(folder, 'bills.sqlite')
  const goal = { id: 'one', usedUsd: 0.1, limitUsd: 0.5 }
  const day = '2026-12-15'
  const next = '2026-12-16'
  const first = new ModelUsageLedger(path)
  const turn = first.reserve(day, 0.3, 0.4, goal)
  first.close()
  const other = new ModelUsageLedger(path)
  try {
    expect(other.dailySummary(0.4, day)).toMatchObject({ heldUsd: 0.3, remainingUsd: 0.1 })
    expect(() => other.reserve(day, 0.2, 0.4)).toThrow(/limit/)
    expect(other.dailySummary(0.4, next).heldUsd).toBe(0)
    expect(() => other.reserve(next, 0.2, 0.4, goal)).toThrow(/limit/)
    const unsubmitted = other.reserve(next, 0.05, 0.4, goal)
    expect(() => other.cancelUnsent({ ...unsubmitted, day })).toThrow(/Unknown/)
    other.cancelUnsent(unsubmitted)
    expect(() => other.cancelUnsent(unsubmitted)).toThrow(/Unknown/)
    expect(other.dailySummary(0.4, next)).toMatchObject({ heldUsd: 0, totalCalls: 0 })
    expect(other.goalSpend(goal.id)).toEqual({ heldUsd: 0.3, chargedUsd: 0.1 })
    const bill = { provider: 'one', model: 'one', inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, costUsd: 0.15 }
    other.settle(turn, bill)
    expect(() => other.settle(turn, bill)).toThrow(/Unknown/)
    expect(other.dailySummary(0.4, day)).toMatchObject({ heldUsd: 0, totalCostUsd: 0.15, remainingUsd: 0.25 })
    expect(other.goalSpend(goal.id)).toEqual({ heldUsd: 0, chargedUsd: 0.25 })
    expect(() => other.reserve(next, 0.3, 0.4, goal)).toThrow(/limit/)
    expect(other.reserve(next, 0.25, 0.4, goal).usd).toBe(0.25)
  } finally {
    other.close()
    rmSync(folder, { recursive: true, force: true })
  }
})
