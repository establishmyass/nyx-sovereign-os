/**
 * Pure type definitions for Sovereign Skydive full-duplex voice + GUI co-pilot HCI.
 * @module @nyx-os/skydive/types
 */

/** Target visual surface driven by Skydive. */
export type SkydiveSurface = 'pc-desktop' | 'vps-browser-vault'

/** Execution trust mode balancing coaching, preview safety, and speed. */
export type SkydiveMode = 'guide' | 'dry-run' | 'paced' | 'turbo'

/** Runtime lifecycle state of the active Skydive session. */
export type SkydiveSessionState = 'idle' | 'active' | 'paused' | 'yielded-to-human' | 'halted'

/** Normalized GUI action primitives. */
export type SkydiveGuiActionKind =
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'drag'
  | 'type'
  | 'hotkey'
  | 'scroll'
  | 'wait'

/** Execution state of one proposed GUI action inside the co-pilot queue. */
export type SkydiveActionStatus =
  | 'preview'
  | 'countdown'
  | 'awaiting-confirmation'
  | 'ready'
  | 'executed'
  | 'preempted'
  | 'yielded-to-human'
  | 'blocked'

/** 2-stage Sentinel risk tier assigned to a proposed GUI action. */
export type SkydiveRiskLevel = 'low' | 'medium' | 'high' | 'blocked'

/** Visual guidance overlay primitive drawn over the live screen canvas. */
export type SkydiveHudKind = 'pointer' | 'highlight-box' | 'arrow' | 'step-badge' | 'note'

/** One active HUD overlay element rendered in `/sovereign` or the local PC overlay. */
export interface SkydiveHudAnnotation {
  readonly id: string
  readonly kind: SkydiveHudKind
  readonly label: string
  readonly x: number
  readonly y: number
  readonly width?: number
  readonly height?: number
  readonly toX?: number
  readonly toY?: number
  readonly color: string
  readonly createdAt: number
  readonly expiresAt: number
}

/** One active visual frame kept inside the Skydive-Neo 5-slot state arena. */
export interface SkydiveFrameSlot {
  readonly seq: number
  readonly timestamp: number
  readonly surface: SkydiveSurface
  readonly windowTitle: string
  readonly width: number
  readonly height: number
  readonly digest: string
  readonly summary: string
  readonly cursorX: number
  readonly cursorY: number
}

/** Compressed historical delta produced when distant screenshots fold out of the 5-slot arena. */
export interface SkydiveFoldedSpan {
  readonly fromSeq: number
  readonly toSeq: number
  readonly timestamp: number
  readonly windowTitle: string
  readonly summary: string
  readonly tokensSavedEstimate: number
}

/** One GUI action tracked in the steerable execution queue. */
export interface SkydiveQueuedAction {
  readonly id: string
  readonly action: SkydiveGuiActionKind
  readonly targetLabel: string
  readonly x?: number
  readonly y?: number
  readonly toX?: number
  readonly toY?: number
  readonly text?: string
  readonly hotkey?: string
  readonly scrollDeltaY?: number
  readonly windowTitle: string
  readonly risk: SkydiveRiskLevel
  readonly requiresConfirmation: boolean
  readonly reason: string
  readonly status: SkydiveActionStatus
  readonly createdAt: number
  readonly executeAfter: number
  readonly outcome?: string
}

/** Causal voice steering, interrupt, or side-remark event recorded in the session spine. */
export interface SkydiveVoiceEvent {
  readonly seq: number
  readonly transcript: string
  readonly isFinal: boolean
  readonly classification: 'interrupt' | 'side-question' | 'steer' | 'interim'
  readonly continuePreviousTask: boolean
  readonly preemptedCount: number
  readonly timestamp: number
}

/** Result returned by `ingestUtterance()`. */
export interface SkydiveUtteranceResult {
  readonly event: SkydiveVoiceEvent
  readonly sessionState: SkydiveSessionState
  readonly activeGoal: string
  readonly continuePreviousTask: boolean
  readonly preemptedActionIds: readonly string[]
}

/** Read-only snapshot exposed to `/sovereign`, systemPrompt, and model tools. */
export interface SkydiveSessionSnapshot {
  readonly sessionId: string
  readonly state: SkydiveSessionState
  readonly surface: SkydiveSurface
  readonly mode: SkydiveMode
  readonly activeGoal: string
  readonly pausedGoal?: string
  readonly sideRemarkActive: boolean
  readonly preActionGraceMs: number
  readonly humanHoldUntil: number
  readonly lastEmergencyTrigger?: string
  readonly skippedStaticFrames: number
  readonly foldedFramesCount: number
  readonly estimatedTokensSaved: number
  readonly frameArena: readonly SkydiveFrameSlot[]
  readonly foldedTimeline: readonly SkydiveFoldedSpan[]
  readonly annotations: readonly SkydiveHudAnnotation[]
  readonly actions: readonly SkydiveQueuedAction[]
  readonly recentVoice: readonly SkydiveVoiceEvent[]
  readonly updatedAt: number
}

/** Safety assessment returned by the 2-stage Sentinel GUI gate. */
export interface SkydiveSafetyVerdict {
  readonly risk: SkydiveRiskLevel
  readonly requiresConfirmation: boolean
  readonly reason: string
}

/** Plugin configuration for `@nyx-os/skydive`. */
export interface SovereignSkydiveConfig {
  readonly defaultSurface?: SkydiveSurface | undefined
  readonly defaultMode?: SkydiveMode | undefined
  readonly preActionGraceMs?: number | undefined
  readonly arenaCapacity?: number | undefined
  readonly humanYieldCooldownMs?: number | undefined
  readonly bridgeRoutePath?: string | undefined
  readonly bridgeSecretRef?: string | undefined
  readonly fallbackSecretRef?: string | undefined
  readonly maxBodyBytes?: number | undefined
  readonly registerTools?: boolean | undefined
  readonly injectContext?: boolean | undefined
}
