/**
 * Pure type definitions for `@nyx-os/cortex`.
 * @module @nyx-os/cortex/types
 */

import type { Branded } from '@nyx-os/kernel'

/** Branded identifier of one sleep-time consolidation & reflection dream journal record. */
export type DreamId = Branded<'DreamId'>

/** Origin trigger for a sleep-time consolidation cycle. */
export type DreamTrigger = 'manual' | 'scheduled' | 'tool'

/** Priority severity of a proactive predictive-care signal. */
export type AnticipationSeverity = 'info' | 'attention' | 'urgent'

/** Durable synthesis entry produced by Letta-style sleep-time compute. */
export interface DreamJournalRecord {
  readonly id: DreamId
  readonly trigger: DreamTrigger
  readonly createdAt: number
  readonly mergedDuplicates: number
  readonly prunedStale: number
  readonly boostedCoreCount: number
  readonly overdueCommitments: number
  readonly blockedMissions: number
  readonly quarantinedTools: number
  readonly activeTaints: number
  readonly offlineNodes: number
  readonly synthesis: string
}

/** One proactive predictive-care signal surfaced before the owner has to ask. */
export interface AnticipationSignal {
  readonly severity: AnticipationSeverity
  readonly category: 'commitment' | 'mission' | 'forge' | 'security' | 'mesh' | 'budget'
  readonly summary: string
  readonly recommendedAction: string
}

/** Aggregated predictive-care briefing across all Sovereign subsystems. */
export interface AnticipationBrief {
  readonly generatedAt: number
  readonly signals: readonly AnticipationSignal[]
}

/** Unified cognitive & frontier-defense telemetry across the 5 research pillars. */
export interface CortexStatusSnapshot {
  readonly totalDreams: number
  readonly lastDreamAt: number | null
  readonly memoryStats: {
    readonly totalMemories: number
    readonly pinnedMemories: number
    readonly totalEntities: number
    readonly openCommitments: number
  } | null
  readonly activeTaints: number
  readonly suspiciousTaints: number
  readonly reflectionCount: number
  readonly forgeQuarantinedCount: number
  readonly forgeDriftingCount: number
  readonly banditArmCount: number
  readonly urgentSignalCount: number
  readonly attentionSignalCount: number
}

/** Plugin configuration for {@link SovereignCortexService}. */
export interface SovereignCortexConfig {
  /** SQLite file path for the dream journal, or `:memory:` for ephemeral testing. */
  dbPath: string
  /** Background sleep-time consolidation interval in milliseconds (`0` disables timer). */
  dreamIntervalMs: number
  /** Deliver a digest notification via Proactive Pulse when scheduled cycles run. */
  notifyOnScheduledDream: boolean
  /** Contribute urgent/attention predictive-care signals into `ctx.systemPrompt`. */
  injectContext: boolean
  /** Register `cortex_dream`, `cortex_anticipate`, and `cortex_status` tools on `ctx.tools`. */
  registerTools: boolean
}
