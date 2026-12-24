import { describe, expect, it } from 'vitest'
import { describeTime, readTimeOf, type PlanTime } from '../src/plan-routes.ts'

const zone = 'America/Chicago'
const roundTrip = (when: PlanTime): PlanTime => describeTime({ nextRunAt: 0, intervalMs: 0, scheduleKind: 'cron', ...readTimeOf({ ...when }, zone, undefined) } as never)

describe('when a plan runs', () => {
  it('comes back to the form the way it was chosen', () => {
    const choices: PlanTime[] = [
      { kind: 'days', time: '07:05', days: [0, 1, 2, 3, 4, 5, 6] }, { kind: 'days', time: '20:00', days: [1, 3, 5] }, { kind: 'hours', from: 9, to: 18, every: 3, days: [1, 2, 3, 4, 5] },
      { kind: 'month', time: '09:30', day: 15 }, { kind: 'every', minutes: 45 }, { kind: 'mail', from: 'lan', subject: '' }, { kind: 'hook' },
    ]
    for (const when of choices) expect(roundTrip(when)).toEqual(when)
  })

  it('understands her own cron lines, and leaves the ones alone that the form can\'t show', () => {
    const show = (cronExpr: string): PlanTime => describeTime({ scheduleKind: 'cron', cronExpr, intervalMs: 0, nextRunAt: 0 })
    expect(show('0 8 * * 1-5')).toEqual({ kind: 'days', time: '08:00', days: [1, 2, 3, 4, 5] })
    expect(show('*/15 8-10 1,15 * *')).toEqual({ kind: 'custom', cron: '*/15 8-10 1,15 * *' })
    expect(readTimeOf({ kind: 'custom', cron: 'x' }, zone, { cronExpr: '*/15 8-10 1,15 * *' } as never)).toEqual({ scheduleKind: 'cron', cronExpr: '*/15 8-10 1,15 * *' })
  })

  it('refuses times that make no sense', () => {
    for (const when of [{ kind: 'days', time: '25:00', days: [1] }, { kind: 'days', time: '08:00', days: [] }, { kind: 'hours', from: 18, to: 9, every: 1, days: [1] }, { kind: 'month', time: '08:00', day: 32 }, { kind: 'every', minutes: 1 }, { kind: 'once', at: '2020-01-01T09:00' }, { kind: 'once', at: 'soon' }, {}]) {
      expect(() => readTimeOf(when, zone, undefined)).toThrow()
    }
  })
})
