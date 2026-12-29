/**
 * Learns which model and which effort are enough for a kind of work. An arm is a pair of the two. Another arm than the
 * usual one has to show that it does the work well enough with high probability, and the usual one stays until its own
 * runs speak against it. The cheapest of those is taken, and without one the strongest. All of it is plain arithmetic on
 * what came of earlier runs, so that a test can play it through.
 * @module @nyx-os/router/learning
 */

import type { ReasoningEffort } from '@nyx-os/llm'
import type { RoutingArmInsight, RoutingPriority } from './types.ts'

export interface Arm {
  readonly route: string
  readonly effort: ReasoningEffort
}

/** What came of one run. */
export interface Judged extends Arm {
  readonly isGood: boolean
  readonly costUsd: number
  readonly at: number
  readonly ms?: number
}

/** So many of a hundred runs have to go well. */
export const FLOOR = 0.8
/** So sure it has to be that an arm keeps the floor. */
const SURE = 0.9
/** Below this many judged runs, nothing is learned yet. */
export const ENOUGH = 40
/** One run in so many tries something cheaper or better on the active objective. */
export const TRY_EVERY = 8
/** The usual choice is left when its own runs make it this improbable. In between, there isn't enough to say so, and it holds. */
const DOUBTFUL = 0.1
/** An arm that keeps the floor with less than this chance isn't tried. */
const HOPELESS = 0.05
/** Each newer run of the same arm makes an older one count a little less, and so does time. A model can get worse, or better. */
const FADE = 0.99
const HALF_LIFE_MS = 45 * 86_400_000

/** What a higher effort costs beside a medium one, until it has been measured. */
const EFFORT_COST: Readonly<Record<ReasoningEffort, number>> = { low: 0.6, medium: 1, high: 1.7, max: 2.5 }

export const armKey = ({ route, effort }: Arm): string => `${route} ${effort}`

interface Known {
  readonly good: number
  readonly bad: number
  readonly costUsd: number
  readonly msTotal: number
  readonly msWeight: number
  readonly count: number
}

const EMPTY_KNOWN: Known = { good: 0, bad: 0, costUsd: 0, msTotal: 0, msWeight: 0, count: 0 }

/** The newest run last. */
export function weigh(runs: readonly Judged[], now: number): ReadonlyMap<string, Known> {
  const known = new Map<string, { good: number, bad: number, costUsd: number, msTotal: number, msWeight: number, count: number, fade: number }>()
  for (const run of runs.toReversed()) {
    const arm = known.get(armKey(run)) ?? { good: 0, bad: 0, costUsd: 0, msTotal: 0, msWeight: 0, count: 0, fade: 1 }
    const weight = arm.fade * 0.5 ** (Math.max(0, now - run.at) / HALF_LIFE_MS)
    arm[run.isGood ? 'good' : 'bad'] += weight
    arm.costUsd += weight * run.costUsd
    if (run.ms !== undefined && Number.isFinite(run.ms) && run.ms > 0) {
      arm.msTotal += weight * run.ms
      arm.msWeight += weight
    }
    arm.count += 1
    arm.fade *= FADE
    known.set(armKey(run), arm)
  }
  return known
}

/** How probable it is that this arm does the work well at least as often as the floor asks. */
export function chanceToKeepFloor({ good, bad }: Pick<Known, 'good' | 'bad'>, floor: number = FLOOR): number {
  return 1 - betaBelow(floor, 1 + good, 1 + bad)
}

export interface Question {
  /** What does the work as long as nothing is known. */
  readonly usual: Arm
  /** What does it when no arm is good enough. */
  readonly strongest: Arm
  readonly arms: readonly Arm[]
  readonly runs: readonly Judged[]
  /** The price of an arm's model for the same amount of text. */
  readonly priceOf: (arm: Arm) => number
  /** Optimization goal for comparing eligible arms. */
  readonly priority?: RoutingPriority
  /** Nothing hangs on this run that couldn't be done again. */
  readonly mayTry: boolean
  readonly now: number
  readonly random: () => number
}

export type Reason = 'usual' | 'enough' | 'strongest' | 'try'

export interface EvaluatedArms {
  readonly judged: number
  readonly ready: boolean
  readonly best: Arm
  readonly reason: Exclude<Reason, 'try'>
  readonly insights: readonly RoutingArmInsight[]
  readonly score: (arm: Arm) => number
  readonly chance: (arm: Arm) => number
  readonly quality: (arm: Arm) => number
  readonly optimisticQuality: (arm: Arm) => number
}

/** Evaluate all candidate arms deterministically using exponentially decayed long-term outcomes. */
export function evaluateArms({ usual, strongest, arms, runs, priceOf, priority = 'balanced', now }: Omit<Question, 'mayTry' | 'random'>): EvaluatedArms {
  const known = weigh(runs, now)
  const of = (arm: Arm): Known => known.get(armKey(arm)) ?? EMPTY_KNOWN
  const keys = new Set(arms.map(armKey))
  const judged = runs.filter(run => keys.has(armKey(run))).length

  // What a run costs by the prices is put on the scale of what runs really cost.
  const byPrice = (arm: Arm): number => priceOf(arm) * EFFORT_COST[arm.effort]
  const spent = arms.reduce((sum, arm) => sum + of(arm).costUsd, 0)
  const expected = arms.reduce((sum, arm) => sum + (of(arm).good + of(arm).bad) * byPrice(arm), 0)
  const scale = expected > 0 ? spent / expected : 0
  const cost = (arm: Arm): number => {
    const { good, costUsd } = of(arm)
    // A few runs say little about the cost, so the price counts as much as five of them.
    // Charge unsuccessful attempts to successful work. Smooth sparse observations with
    // the same price prior and a conservative expected success rate.
    return (costUsd + 5 * scale * byPrice(arm)) / (good + 5 * FLOOR)
  }
  const observedLatency = arms.map(of).filter(k => k.msWeight > 0).map(k => k.msTotal / k.msWeight)
  const baselineMs = observedLatency.length > 0 ? observedLatency.reduce((sum, value) => sum + value, 0) / observedLatency.length : 0
  const quality = (arm: Arm): number => {
    const { good, bad } = of(arm)
    return (1 + good) / (2 + good + bad)
  }
  const optimisticQuality = (arm: Arm): number => {
    const { good, bad } = of(arm)
    return (1 + good + 3) / (2 + good + bad + 3)
  }
  const latency = (arm: Arm): number => {
    if (baselineMs <= 0) return 0
    const { msTotal, msWeight } = of(arm)
    const priorMs = baselineMs * (EFFORT_COST[arm.effort] / EFFORT_COST.medium)
    const meanMs = (msTotal + 3 * priorMs) / (msWeight + 3)
    return meanMs / Math.max(0.2, quality(arm))
  }
  const score = (arm: Arm): number => {
    if (priority === 'cost') return cost(arm)
    if (priority === 'latency') return baselineMs > 0 ? latency(arm) : cost(arm)
    if (priority === 'quality') return -quality(arm)
    return baselineMs > 0 ? cost(arm) * (1 + 0.15 * Math.min(3, latency(arm) / baselineMs)) : cost(arm)
  }
  const chance = (arm: Arm): number => chanceToKeepFloor(of(arm))
  const isUsual = (arm: Arm): boolean => armKey(arm) === armKey(usual)
  const eligible = (arm: Arm): boolean => chance(arm) >= (isUsual(arm) ? DOUBTFUL : SURE)
  const compare = (a: Arm, b: Arm): number => {
    const diff = score(a) - score(b)
    if (Math.abs(diff) > 1e-12) return diff
    const costDiff = cost(a) - cost(b)
    if (Math.abs(costDiff) > 1e-12) return costDiff
    return Number(isUsual(b)) - Number(isUsual(a))
  }
  const ready = judged >= ENOUGH
  const good = arms.filter(eligible)
  const enough = ready ? [...good].sort(compare)[0] : undefined
  const best = !ready ? usual : enough ?? strongest
  const reason: Exclude<Reason, 'try'> = !ready ? 'usual' : enough === undefined ? 'strongest' : isUsual(best) ? 'usual' : 'enough'
  const insights: RoutingArmInsight[] = arms.map((arm) => {
    const stats = of(arm)
    return {
      route: arm.route,
      effort: arm.effort,
      samples: stats.count,
      successRate: Number(quality(arm).toFixed(4)),
      chanceToKeepFloor: Number(chance(arm).toFixed(4)),
      effectiveCostUsd: Number(cost(arm).toFixed(6)),
      avgMs: stats.msWeight > 0 ? Math.round(stats.msTotal / stats.msWeight) : 0,
      eligible: eligible(arm),
    }
  })
  return { judged, ready, best, reason, insights, score, chance, quality, optimisticQuality }
}

export function chooseArm(question: Question): { readonly arm: Arm, readonly reason: Reason } {
  const { usual, arms, priority = 'balanced', mayTry, random } = question
  const evaluated = evaluateArms(question)
  if (!evaluated.ready) return { arm: usual, reason: 'usual' }
  const { best, reason, score, chance, quality, optimisticQuality } = evaluated
  if (mayTry && random() < 1 / TRY_EVERY) {
    // Explore the candidate with the largest expected improvement on the active objective.
    const gain = (arm: Arm): number => {
      if (armKey(arm) === armKey(best)) return 0
      if (priority === 'quality') return chance(arm) * (optimisticQuality(arm) - quality(best))
      return chance(arm) * (score(best) - score(arm))
    }
    const next = arms.filter(arm => gain(arm) > 0 && chance(arm) > HOPELESS).sort((a, b) => gain(b) - gain(a))[0]
    if (next !== undefined) return { arm: next, reason: 'try' }
  }
  return { arm: best, reason }
}

/** The part of a beta distribution that lies below x, by its continued fraction (Lentz). */
function betaBelow(x: number, a: number, b: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x))
  return x < (a + 1) / (a + b + 2) ? front * fraction(x, a, b) / a : 1 - front * fraction(1 - x, b, a) / b
}

function fraction(x: number, a: number, b: number): number {
  const TINY = 1e-300
  const solid = (value: number): number => Math.abs(value) < TINY ? TINY : value
  let c = 1
  let d = 1 / solid(1 - (a + b) * x / (a + 1))
  let sum = d
  for (let m = 1; m <= 300; m += 1) {
    const even = m * (b - m) * x / ((a + 2 * m - 1) * (a + 2 * m))
    d = 1 / solid(1 + even * d)
    c = solid(1 + even / c)
    sum *= d * c
    const odd = -(a + m) * (a + b + m) * x / ((a + 2 * m) * (a + 2 * m + 1))
    d = 1 / solid(1 + odd * d)
    c = solid(1 + odd / c)
    const step = d * c
    sum *= step
    if (Math.abs(step - 1) < 1e-10) break
  }
  return sum
}

/** Stirling's series, moved up to where it is exact enough. */
function logGamma(value: number): number {
  let shift = 0
  let x = value
  while (x < 8) { shift -= Math.log(x); x += 1 }
  const square = 1 / (x * x)
  return shift + (x - 0.5) * Math.log(x) - x + 0.5 * Math.log(2 * Math.PI) + (1 / 12 - square * (1 / 360 - square / 1260)) / x
}
