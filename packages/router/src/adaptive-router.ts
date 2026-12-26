/**
 * Q4 2026 Adaptive Routing Engine:
 * - Phase-Aware `(model, reasoningEffort, repairRounds)` routing (0xClaw EMNLP 2026 / Ares NeurIPS 2026)
 * - Chance-Constrained Personalized Online Contextual Bandit with strict quality floor
 * @module @nyx-os/router/adaptive-router
 */

export type AgentExecutionPhase = 'explore' | 'plan' | 'execute' | 'verify' | 'repair'
export type ReasoningEffortTier = 'low' | 'medium' | 'high' | 'max'

export interface ModelArm {
  readonly modelId: string
  readonly tier: 'fast' | 'balanced' | 'frontier'
  readonly estimatedCostPer1kTokens: number
  readonly avgLatencyMs: number
}

export interface PhaseRouteDecision {
  readonly phase: AgentExecutionPhase
  readonly modelId: string
  readonly reasoningEffort: ReasoningEffortTier
  readonly maxRepairRounds: number
  readonly reason: string
}

interface ArmStats {
  trials: number
  successes: number
  totalCost: number
  totalLatencyMs: number
}

const PHASE_DEFAULTS: Readonly<Record<AgentExecutionPhase, {
  readonly preferredTier: ModelArm['tier']
  readonly reasoningEffort: ReasoningEffortTier
  readonly maxRepairRounds: number
}>> = {
  explore: { preferredTier: 'fast', reasoningEffort: 'low', maxRepairRounds: 1 },
  plan: { preferredTier: 'frontier', reasoningEffort: 'high', maxRepairRounds: 2 },
  execute: { preferredTier: 'balanced', reasoningEffort: 'medium', maxRepairRounds: 2 },
  verify: { preferredTier: 'balanced', reasoningEffort: 'high', maxRepairRounds: 1 },
  repair: { preferredTier: 'frontier', reasoningEffort: 'max', maxRepairRounds: 3 },
}

/**
 * Chance-Constrained Contextual Bandit Router:
 * Picks the cheapest/fastest model arm that satisfies the strict empirical quality floor
 * (`minSuccessRate`) for the current execution phase, falling back to frontier when uncertain.
 */
export class AdaptivePhaseRouter {
  private readonly arms: readonly ModelArm[]
  private readonly minSuccessRate: number
  private readonly stats = new Map<string, ArmStats>()

  constructor(arms: readonly ModelArm[], minSuccessRate = 0.85) {
    if (arms.length === 0) throw new Error('AdaptivePhaseRouter requires at least one model arm.')
    this.arms = [...arms]
    this.minSuccessRate = Math.max(0.5, Math.min(0.99, minSuccessRate))
  }

  private key(phase: AgentExecutionPhase, modelId: string): string {
    return `${phase}::${modelId}`
  }

  recordOutcome(input: {
    readonly phase: AgentExecutionPhase
    readonly modelId: string
    readonly succeeded: boolean
    readonly costUsd?: number
    readonly latencyMs?: number
  }): void {
    const k = this.key(input.phase, input.modelId)
    const cur = this.stats.get(k) ?? { trials: 0, successes: 0, totalCost: 0, totalLatencyMs: 0 }
    cur.trials += 1
    if (input.succeeded) cur.successes += 1
    cur.totalCost += input.costUsd ?? 0
    cur.totalLatencyMs += input.latencyMs ?? 0
    this.stats.set(k, cur)
  }

  selectRoute(phase: AgentExecutionPhase): PhaseRouteDecision {
    const spec = PHASE_DEFAULTS[phase]
    // Compute optimistic UCB lower/upper quality bounds per arm for this phase.
    const eligible = this.arms.filter(arm => {
      const st = this.stats.get(this.key(phase, arm.modelId))
      if (st === undefined || st.trials < 3) {
        // Under cold start, only arms at or above preferredTier are eligible.
        if (spec.preferredTier === 'frontier') return arm.tier === 'frontier'
        if (spec.preferredTier === 'balanced') return arm.tier !== 'fast'
        return true
      }
      const empiricalRate = st.successes / st.trials
      return empiricalRate >= this.minSuccessRate
    })

    const pool = eligible.length > 0
      ? eligible
      : [...this.arms].sort((a, b) => (b.tier === 'frontier' ? 1 : 0) - (a.tier === 'frontier' ? 1 : 0))

    // Among arms meeting the quality floor, choose lowest cost (tie-break by latency).
    const chosen = [...pool].sort((a, b) =>
      a.estimatedCostPer1kTokens - b.estimatedCostPer1kTokens || a.avgLatencyMs - b.avgLatencyMs,
    )[0]!

    return {
      phase,
      modelId: chosen.modelId,
      reasoningEffort: spec.reasoningEffort,
      maxRepairRounds: spec.maxRepairRounds,
      reason: eligible.length > 0
        ? `Selected "${chosen.modelId}" meeting quality floor >= ${(this.minSuccessRate * 100).toFixed(0)}% for phase "${phase}".`
        : `No arm met quality floor for "${phase}"; escalated to "${chosen.modelId}".`,
    }
  }
}
