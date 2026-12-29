import { describe, expect, it } from 'vitest'
import { FLOOR, armKey, chanceToKeepFloor, chooseArm, type Arm, type Judged } from '../src/learning.ts'

/** The same numbers in every run of the test. */
const chance = (seed: number) => (): number => {
  seed = (seed + 0x6D2B79F5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const FAST = 'p/fast'
const BEST = 'p/best'
const PRICE: Record<string, number> = { [FAST]: 2, [BEST]: 4 }
const EFFORT = { low: 0.6, medium: 1, high: 1.7, max: 2.5 }
const arms = [FAST, BEST].flatMap(route => (['low', 'medium', 'high'] as const).map((effort): Arm => ({ route, effort })))
const strongest: Arm = { route: BEST, effort: 'high' }
const RUNS = 3000
/** The model gets worse here. */
const TURN = 1500

/** Some months of work. What a run costs and whether it goes well is up to chance. */
function play(usual: Arm, usable: readonly Arm[], quality: (arm: Arm, isLate: boolean) => number) {
  const sum = { good: 0, cost: 0, usualGood: 0, usualCost: 0, late: 0, tries: 0 }
  const seeds = [101, 202, 303, 404, 505, 606]
  for (const seed of seeds) {
    const luck = chance(seed * 104_729)
    const world = chance(seed * 1_299_709)
    const costs = (arm: Arm): number => (PRICE[arm.route] ?? 0) * EFFORT[arm.effort] * Math.exp((world() + world() + world() - 1.5) * 1.2)
    const runs: Judged[] = []
    for (let i = 0; i < RUNS; i += 1) {
      const now = i * 2_500_000
      const { arm, reason } = chooseArm({ usual, strongest, arms: usable, runs: runs.slice(-400), priceOf: ({ route }) => PRICE[route] ?? 0, mayTry: luck() < 0.6, now, random: luck })
      const isLate = i >= TURN
      const isGood = world() < quality(arm, isLate)
      const costUsd = costs(arm)
      runs.push({ ...arm, isGood, costUsd, at: now })
      sum.good += Number(isGood)
      sum.cost += costUsd
      if (reason === 'try') sum.tries += 1
      if (i >= TURN + 200) sum.late += Number(isGood)
      sum.usualGood += Number(world() < quality(usual, isLate))
      sum.usualCost += costs(usual)
    }
  }
  const all = RUNS * seeds.length
  return { good: sum.good / all, late: sum.late / ((RUNS - TURN - 200) * seeds.length), usualGood: sum.usualGood / all, tries: sum.tries / all, costShare: sum.cost / sum.usualCost }
}

// It plays thousands of runs, which takes a while on a busy machine.
describe('learning which model is enough', { timeout: 60_000 }, () => {
  it('counts failed attempts in the cost of delivering a successful task', () => {
    const cheaper = { route: FAST, effort: 'high' } as const
    const runs: Judged[] = Array.from({length:200}, (_,i)=>[
      {...cheaper, isGood:i%10!==0,costUsd:0.096,at:1000},
      {...strongest,isGood:true,costUsd:0.10,at:1000},
    ]).flat()
    const ask = (history:Judged[]) => chooseArm({usual:cheaper,strongest,arms:[cheaper,strongest],runs:history,
      priceOf:()=>1,mayTry:false,now:1000,random:()=>0.5})
    expect(ask(runs).arm).toEqual(strongest)
    expect(ask(runs.map(r=>({...r,isGood:true}))).arm).toEqual(cheaper)
  })

  it('knows how probable it is that an arm keeps the floor', () => {
    // After twenty good runs and none that failed it is 1 - 0.8^21.
    expect(chanceToKeepFloor({ good: 20, bad: 0 })).toBeCloseTo(1 - 0.8 ** 21, 8)
    expect(chanceToKeepFloor({ good: 0, bad: 0 })).toBeCloseTo(1 - FLOOR, 8)
    // One of two is as likely above the middle as below.
    expect(chanceToKeepFloor({ good: 30, bad: 30 }, 0.5)).toBeCloseTo(0.5, 8)
    expect(chanceToKeepFloor({ good: 5, bad: 25 })).toBeLessThan(1e-6)
  })

  it('keeps the floor and costs less than the fixed choice, also when the cheaper way gets worse in the middle', () => {
    const result = play(strongest, arms.filter(arm => arm.route === BEST), ({ effort }, isLate) => effort === 'low' ? 0.74 : effort === 'high' ? 0.95 : isLate ? 0.6 : 0.93)
    expect(result.good).toBeGreaterThan(FLOOR)
    expect(result.late).toBeGreaterThan(0.9)
    expect(result.costShare).toBeLessThan(0.95)
    expect(result.tries).toBeLessThan(0.1)
  })

  it('costs less when a cheaper way is good enough, and no more when none is', () => {
    const cheap: Arm = { route: FAST, effort: 'medium' }
    const best = ({ effort }: Arm): number => effort === 'low' ? 0.88 : 0.95
    const some = play(cheap, arms, arm => arm.route === BEST ? best(arm) : arm.effort === 'low' ? 0.89 : 0.92)
    expect(some.good).toBeGreaterThan(FLOOR)
    expect(some.costShare).toBeLessThan(1)
    const none = play(cheap, arms, arm => arm.route === BEST ? best(arm) : arm.effort === 'low' ? 0.7 : 0.91)
    expect(none.good).toBeGreaterThan(FLOOR)
    expect(none.costShare).toBeLessThan(1.02)
  })

  it('leaves the usual model when that gets worse, where the fixed choice falls below the floor', () => {
    const result = play({ route: FAST, effort: 'medium' }, arms, (arm, isLate) => arm.route === BEST ? (arm.effort === 'low' ? 0.88 : 0.95) : isLate ? 0.55 : 0.91)
    expect(result.usualGood).toBeLessThan(FLOOR)
    expect(result.good).toBeGreaterThan(0.88)
    expect(result.late).toBeGreaterThan(0.9)
  })

  it('stays with the usual one until there is enough to go by, and then takes the strongest rather than the cheapest when all fail', () => {
    const usual: Arm = { route: FAST, effort: 'medium' }
    const ask = (runs: Judged[], random = 0.99, mayTry = true) => chooseArm({ usual, strongest, arms, runs, priceOf: ({ route }) => PRICE[route] ?? 0, mayTry, now: 1000, random: () => random })
    const failed = (count: number): Judged[] => arms.flatMap(arm => Array.from({ length: count }, () => ({ ...arm, isGood: false, costUsd: 1, at: 0 })))
    expect(ask(failed(6))).toEqual({ arm: usual, reason: 'usual' })
    expect(ask(failed(10))).toEqual({ arm: strongest, reason: 'strongest' })
    // Nothing is tried of which it is known that it fails.
    expect(ask(failed(30), 0).reason).toBe('strongest')
    const good = Array.from({ length: 60 }, (): Judged => ({ ...usual, isGood: true, costUsd: 1, at: 0 }))
    expect(ask(good, 0)).toEqual({ arm: { route: FAST, effort: 'low' }, reason: 'try' })
    expect(armKey(ask(good, 0, false).arm)).toBe(armKey(usual))
  })

  it('optimizes by latency, quality, and balanced objectives when priority is set', () => {
    const quick: Arm = { route: 'p/quick', effort: 'medium' }
    const cheapSlow: Arm = { route: 'p/cheap', effort: 'medium' }
    const elite: Arm = { route: 'p/elite', effort: 'high' }
    const pool = [quick, cheapSlow, elite]
    const runs: Judged[] = [
      ...Array.from({ length: 40 }, (_, i): Judged => ({ ...quick, isGood: i % 10 !== 0, costUsd: 0.05, ms: 400, at: 1000 })),
      ...Array.from({ length: 40 }, (_, i): Judged => ({ ...cheapSlow, isGood: i % 10 !== 0, costUsd: 0.04, ms: 6000, at: 1000 })),
      ...Array.from({ length: 40 }, (): Judged => ({ ...elite, isGood: true, costUsd: 0.12, ms: 2000, at: 1000 })),
    ]
    const base = { usual: quick, strongest: elite, arms: pool, runs, priceOf: () => 1, mayTry: false, now: 1000, random: () => 0.5 }
    expect(chooseArm({ ...base, priority: 'cost' }).arm).toEqual(cheapSlow)
    expect(chooseArm({ ...base, priority: 'latency' }).arm).toEqual(quick)
    expect(chooseArm({ ...base, priority: 'quality' }).arm).toEqual(elite)
    expect(chooseArm({ ...base, priority: 'balanced' }).arm).toEqual(quick)
  })
})
