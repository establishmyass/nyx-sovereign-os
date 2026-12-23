/**
 * Pure type definitions for `@nyx-os/missions`.
 * @module @nyx-os/missions/types
 */

import type { Branded } from '@nyx-os/kernel'

/** Branded identifier of one durable autonomous mission. */
export type MissionId = Branded<'MissionId'>

/** Lifecycle state of a multi-stage autonomous mission. */
export type MissionStatus = 'active' | 'blocked' | 'paused' | 'completed' | 'failed'

/** Execution state of one verifiable step inside a mission. */
export type MissionStepStatus = 'pending' | 'in_progress' | 'verified' | 'blocked'

/** Input declaring one verifiable step when creating a mission. */
export interface MissionStepInput {
  readonly title: string
  readonly verification?: string
}

/** Persisted step record inside an autonomous mission. */
export interface MissionStepRecord {
  readonly missionId: MissionId
  readonly stepIndex: number
  readonly title: string
  readonly verification: string
  readonly status: MissionStepStatus
  readonly evidence: string
  readonly updatedAt: number
}

/** Persisted autonomous mission including its ordered verifiable steps. */
export interface MissionRecord {
  readonly id: MissionId
  readonly title: string
  readonly objective: string
  readonly status: MissionStatus
  readonly priority: number
  readonly blockerReason: string
  readonly deliverableSummary: string
  readonly steps: readonly MissionStepRecord[]
  readonly createdAt: number
  readonly updatedAt: number
}

/** Input accepted when launching a new autonomous mission. */
export interface CreateMissionInput {
  readonly title: string
  readonly objective: string
  readonly priority?: number
  readonly steps: readonly MissionStepInput[]
}

/** Input accepted when advancing a mission step. */
export interface UpdateMissionStepInput {
  readonly missionId: string
  readonly stepIndex: number
  readonly status: MissionStepStatus
  readonly evidence?: string
}

/** Branded identifier of one stored Reflexion failure-to-rule lesson. */
export type MissionReflectionId = Branded<'MissionReflectionId'>

/** Input accepted when distilling a failure or blocker into a reusable preventive rule. */
export interface MissionReflectionInput {
  readonly missionId?: string
  readonly triggerPattern: string
  readonly failureSummary: string
  readonly rootCause: string
  readonly preventiveRule: string
}

/** Persisted Reflexion lesson reused semantically across future autonomous missions. */
export interface MissionReflectionRecord {
  readonly id: MissionReflectionId
  readonly missionId?: string
  readonly triggerPattern: string
  readonly failureSummary: string
  readonly rootCause: string
  readonly preventiveRule: string
  readonly createdAt: number
}

/** Ranked Reflexion lesson match returned by semantic recall. */
export interface MissionLessonHit {
  readonly reflection: MissionReflectionRecord
  readonly score: number
}

/** Plugin configuration for {@link MissionAutonomyService}. */
export interface MissionAutonomyConfig {
  /** SQLite file path for missions, or `:memory:` for ephemeral testing. */
  dbPath: string
  /** Register model-facing mission management tools when `ctx.tools` is mounted. */
  registerTools: boolean
  /** Contribute active/blocked mission continuity context to `ctx.systemPrompt`. */
  injectContext: boolean
}
