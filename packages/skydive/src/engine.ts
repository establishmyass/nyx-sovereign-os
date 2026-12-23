/**
 * Core stateful engine implementing Skydive-Neo's 5-slot visual state arena, distant
 * screenshot folding, 4 trust modes, HUD annotation layer, full-duplex voice interrupt /
 * steering, human-input-always-wins yielding, and Double-Esc emergency halt.
 * @module @nyx-os/skydive/engine
 */

import { randomUUID } from 'node:crypto'
import { assessSkydiveActionSafety } from './safety.ts'
import type {
  SkydiveFoldedSpan,
  SkydiveFrameSlot,
  SkydiveGuiActionKind,
  SkydiveHudAnnotation,
  SkydiveHudKind,
  SkydiveMode,
  SkydiveQueuedAction,
  SkydiveSessionSnapshot,
  SkydiveSessionState,
  SkydiveSurface,
  SkydiveUtteranceResult,
  SkydiveVoiceEvent,
} from './types.ts'

const TOKENS_SAVED_PER_FOLDED_FRAME = 3400
const MAX_FOLDED_SPANS = 40
const MAX_ACTIONS_HISTORY = 40
const MAX_VOICE_HISTORY = 30
const DEFAULT_HUD_TTL_MS = 120_000

const INTERRUPT_PATTERN = new RegExp(
  '\\b(stop|wait|hold\\s+on|pause|cancel|abort|don\'t\\s+click|do\\s+not\\s+click|hands\\s+off)\\b|'
  + '停|等等|等一下|别点|先别|暂停|取消|算了|停手',
  'i',
)
const SIDE_QUESTION_PATTERN = new RegExp(
  '(?:\\?|？)$|\\b(what\\s+is|why\\s+is|why\\s+did|explain|where\\s+is|how\\s+does)\\b|'
  + '什么意思|为什么|这是什么|解释一下|在哪',
  'i',
)
const IMPERATIVE_EDIT_PATTERN = new RegExp(
  '\\b(click|type|open|close|move|drag|scroll|change|set|switch|update|press|hit|go\\s+to)\\b|'
  + '点|打开|关闭|输入|改|切|拖|滚|按|跳转',
  'i',
)

/** Configuration knobs passed to {@link SkydiveEngine}. */
export interface SkydiveEngineOptions {
  readonly defaultSurface: SkydiveSurface
  readonly defaultMode: SkydiveMode
  readonly preActionGraceMs: number
  readonly arenaCapacity: number
  readonly humanYieldCooldownMs: number
  readonly onAuditEvent?: (input: {
    readonly sessionId: string
    readonly decision: string
    readonly reason: string
  }) => void
}

/** Stateful full-duplex Skydive co-pilot engine. */
export class SkydiveEngine {
  private readonly options: SkydiveEngineOptions
  private sessionId = `sky_${randomUUID().slice(0, 8)}`
  private state: SkydiveSessionState = 'idle'
  private surface: SkydiveSurface
  private mode: SkydiveMode
  private activeGoal = ''
  private pausedGoal: string | undefined
  private sideRemarkActive = false
  private preActionGraceMs: number
  private humanHoldUntil = 0
  private lastEmergencyTrigger: string | undefined
  private frameSeq = 0
  private voiceSeq = 0
  private skippedStaticFrames = 0
  private foldedFramesCount = 0
  private estimatedTokensSaved = 0
  private updatedAt = Date.now()
  private readonly arena: SkydiveFrameSlot[] = []
  private readonly foldedTimeline: SkydiveFoldedSpan[] = []
  private readonly annotations: SkydiveHudAnnotation[] = []
  private readonly actions: SkydiveQueuedAction[] = []
  private readonly voiceHistory: SkydiveVoiceEvent[] = []

  constructor(options: SkydiveEngineOptions) {
    this.options = options
    this.surface = options.defaultSurface
    this.mode = options.defaultMode
    this.preActionGraceMs = Math.max(250, options.preActionGraceMs)
  }

  private emitAudit(decision: string, reason: string): void {
    this.options.onAuditEvent?.({ sessionId: this.sessionId, decision, reason })
  }

  private pruneExpiredHud(now: number): void {
    for (let i = this.annotations.length - 1; i >= 0; i--) {
      const item = this.annotations[i]
      if (item !== undefined && item.expiresAt <= now) {
        this.annotations.splice(i, 1)
      }
    }
  }

  private trimActions(): void {
    while (this.actions.length > MAX_ACTIONS_HISTORY) {
      this.actions.shift()
    }
  }

  /**
   * Start or reset a live Skydive co-pilot session.
   * @param input - target surface, trust mode, goal, and optional grace period.
   * @returns updated session snapshot.
   */
  startSession(input: {
    readonly surface?: SkydiveSurface
    readonly mode?: SkydiveMode
    readonly goal: string
    readonly preActionGraceMs?: number
    readonly now?: number
  }): SkydiveSessionSnapshot {
    const now = input.now ?? Date.now()
    this.sessionId = `sky_${randomUUID().slice(0, 8)}`
    this.state = 'active'
    this.surface = input.surface ?? this.options.defaultSurface
    this.mode = input.mode ?? this.options.defaultMode
    this.activeGoal = input.goal.trim()
    this.pausedGoal = undefined
    this.sideRemarkActive = false
    this.preActionGraceMs = Math.max(250, input.preActionGraceMs ?? this.options.preActionGraceMs)
    this.humanHoldUntil = 0
    this.lastEmergencyTrigger = undefined
    this.frameSeq = 0
    this.voiceSeq = 0
    this.skippedStaticFrames = 0
    this.foldedFramesCount = 0
    this.estimatedTokensSaved = 0
    this.arena.length = 0
    this.foldedTimeline.length = 0
    this.annotations.length = 0
    this.actions.length = 0
    this.voiceHistory.length = 0
    this.updatedAt = now
    this.emitAudit('skydive-session-start', `Started ${this.mode} session on ${this.surface}: ${this.activeGoal.slice(0, 120)}`)
    return this.snapshot(now)
  }

  /**
   * Switch live trust mode (`guide`, `dry-run`, `paced`, or `turbo`).
   * @param mode - next mode.
   * @param now - optional epoch milliseconds.
   * @returns updated session snapshot.
   */
  setMode(mode: SkydiveMode, now: number = Date.now()): SkydiveSessionSnapshot {
    this.mode = mode
    this.updatedAt = now
    if (mode === 'guide') {
      for (let i = 0; i < this.actions.length; i++) {
        const current = this.actions[i]
        if (current !== undefined && (current.status === 'countdown' || current.status === 'ready')) {
          this.actions[i] = { ...current, status: 'preempted', outcome: 'Switched to guide-only mode' }
        }
      }
    }
    return this.snapshot(now)
  }

  /**
   * Pause automatic countdown promotion without discarding active context.
   * @param now - optional epoch milliseconds.
   * @returns updated session snapshot.
   */
  pause(now: number = Date.now()): SkydiveSessionSnapshot {
    if (this.state === 'active') this.state = 'paused'
    this.updatedAt = now
    return this.snapshot(now)
  }

  /**
   * Resume a paused or human-yielded session (clears temporary hold unless halted).
   * @param now - optional epoch milliseconds.
   * @returns updated session snapshot.
   */
  resume(now: number = Date.now()): SkydiveSessionSnapshot {
    if (this.state === 'paused' || this.state === 'yielded-to-human') {
      this.state = 'active'
      this.humanHoldUntil = 0
      this.sideRemarkActive = false
      if (this.pausedGoal !== undefined && this.pausedGoal.length > 0) {
        this.activeGoal = this.pausedGoal
        this.pausedGoal = undefined
      }
    }
    this.updatedAt = now
    return this.snapshot(now)
  }

  /**
   * Emergency kill switch halting all pending execution immediately.
   * @param trigger - halt trigger label (`double-escape`, `voice-stop`, `console-button`, `sentinel`).
   * @param now - optional epoch milliseconds.
   * @returns halted session snapshot.
   */
  emergencyStop(
    trigger: 'double-escape' | 'voice-stop' | 'console-button' | 'sentinel',
    now: number = Date.now(),
  ): SkydiveSessionSnapshot {
    this.state = 'halted'
    this.lastEmergencyTrigger = trigger
    this.updatedAt = now
    for (let i = 0; i < this.actions.length; i++) {
      const current = this.actions[i]
      if (
        current !== undefined
        && (current.status === 'countdown' || current.status === 'ready' || current.status === 'awaiting-confirmation')
      ) {
        this.actions[i] = { ...current, status: 'preempted', outcome: `Emergency stop (${trigger})` }
      }
    }
    this.emitAudit('skydive-emergency-stop', `Halted Skydive session via ${trigger}.`)
    return this.snapshot(now)
  }

  /**
   * Ingest one live screen frame into the Skydive-Neo 5-slot state arena.
   * Static duplicate frames are skipped; overflowing slots fold into `foldedTimeline`.
   * @param input - compact frame metadata and perceptual digest.
   * @returns whether the frame was stored or deduplicated.
   */
  ingestFrame(input: {
    readonly surface?: SkydiveSurface
    readonly windowTitle: string
    readonly width: number
    readonly height: number
    readonly digest: string
    readonly summary: string
    readonly cursorX?: number
    readonly cursorY?: number
    readonly now?: number
  }): { stored: boolean; folded: boolean; slot?: SkydiveFrameSlot } {
    const now = input.now ?? Date.now()
    const cursorX = input.cursorX ?? 0
    const cursorY = input.cursorY ?? 0
    const prev = this.arena[this.arena.length - 1]
    if (
      prev !== undefined
      && prev.digest === input.digest
      && prev.windowTitle === input.windowTitle
      && Math.abs(prev.cursorX - cursorX) < 4
      && Math.abs(prev.cursorY - cursorY) < 4
    ) {
      this.skippedStaticFrames += 1
      return { stored: false, folded: false }
    }

    this.frameSeq += 1
    const slot: SkydiveFrameSlot = {
      seq: this.frameSeq,
      timestamp: now,
      surface: input.surface ?? this.surface,
      windowTitle: input.windowTitle.trim() || 'Desktop',
      width: Math.max(1, Math.round(input.width)),
      height: Math.max(1, Math.round(input.height)),
      digest: input.digest,
      summary: input.summary.trim().slice(0, 240),
      cursorX: Math.round(cursorX),
      cursorY: Math.round(cursorY),
    }
    this.arena.push(slot)
    let folded = false
    const maxCap = Math.max(1, this.options.arenaCapacity)
    while (this.arena.length > maxCap) {
      const oldest = this.arena.shift()
      if (oldest === undefined) break
      folded = true
      this.foldedFramesCount += 1
      this.estimatedTokensSaved += TOKENS_SAVED_PER_FOLDED_FRAME
      const lastSpan = this.foldedTimeline[this.foldedTimeline.length - 1]
      if (lastSpan !== undefined && lastSpan.windowTitle === oldest.windowTitle) {
        this.foldedTimeline[this.foldedTimeline.length - 1] = {
          ...lastSpan,
          toSeq: oldest.seq,
          timestamp: oldest.timestamp,
          summary: `${lastSpan.summary} -> ${oldest.summary}`.slice(-240),
          tokensSavedEstimate: lastSpan.tokensSavedEstimate + TOKENS_SAVED_PER_FOLDED_FRAME,
        }
      } else {
        this.foldedTimeline.push({
          fromSeq: oldest.seq,
          toSeq: oldest.seq,
          timestamp: oldest.timestamp,
          windowTitle: oldest.windowTitle,
          summary: oldest.summary,
          tokensSavedEstimate: TOKENS_SAVED_PER_FOLDED_FRAME,
        })
        while (this.foldedTimeline.length > MAX_FOLDED_SPANS) {
          this.foldedTimeline.shift()
        }
      }
    }
    this.updatedAt = now
    return { stored: true, folded, slot }
  }

  /**
   * Add a visual guidance overlay marker (`pointer`, `highlight-box`, `arrow`, `step-badge`, `note`).
   * @param input - overlay geometry and copy.
   * @returns stored annotation record.
   */
  annotateHud(input: {
    readonly kind: SkydiveHudKind
    readonly label: string
    readonly x: number
    readonly y: number
    readonly width?: number
    readonly height?: number
    readonly toX?: number
    readonly toY?: number
    readonly color?: string
    readonly ttlMs?: number
    readonly now?: number
  }): SkydiveHudAnnotation {
    const now = input.now ?? Date.now()
    this.pruneExpiredHud(now)
    const annotation: SkydiveHudAnnotation = {
      id: `hud_${randomUUID().slice(0, 8)}`,
      kind: input.kind,
      label: input.label.trim().slice(0, 140),
      x: Math.round(input.x),
      y: Math.round(input.y),
      ...(input.width === undefined ? {} : { width: Math.max(1, Math.round(input.width)) }),
      ...(input.height === undefined ? {} : { height: Math.max(1, Math.round(input.height)) }),
      ...(input.toX === undefined ? {} : { toX: Math.round(input.toX) }),
      ...(input.toY === undefined ? {} : { toY: Math.round(input.toY) }),
      color: input.color?.trim() || '#38bdf8',
      createdAt: now,
      expiresAt: now + Math.max(1000, input.ttlMs ?? DEFAULT_HUD_TTL_MS),
    }
    this.annotations.push(annotation)
    while (this.annotations.length > 32) {
      this.annotations.shift()
    }
    this.updatedAt = now
    return annotation
  }

  /**
   * Remove one HUD annotation by id.
   * @param id - annotation id.
   * @returns `true` if removed.
   */
  removeAnnotation(id: string): boolean {
    const idx = this.annotations.findIndex(item => item.id === id)
    if (idx < 0) return false
    this.annotations.splice(idx, 1)
    return true
  }

  /** Clear all active HUD annotations. */
  clearAnnotations(): void {
    this.annotations.length = 0
  }

  /**
   * Propose one GUI action, applying the 2-stage Sentinel trust gate, human-yield cooldown,
   * and current mode (`guide` / `dry-run` / `paced` / `turbo`).
   * @param input - GUI action specification.
   * @returns queued action record (including `'blocked'` or `'preview'` outcomes).
   */
  proposeAction(input: {
    readonly action: SkydiveGuiActionKind
    readonly targetLabel: string
    readonly x?: number
    readonly y?: number
    readonly toX?: number
    readonly toY?: number
    readonly text?: string
    readonly hotkey?: string
    readonly scrollDeltaY?: number
    readonly windowTitle?: string
    readonly now?: number
  }): SkydiveQueuedAction {
    const now = input.now ?? Date.now()
    const windowTitle = input.windowTitle?.trim() || this.arena[this.arena.length - 1]?.windowTitle || 'Desktop'
    const safety = assessSkydiveActionSafety({
      action: input.action,
      windowTitle,
      targetLabel: input.targetLabel,
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(input.hotkey === undefined ? {} : { hotkey: input.hotkey }),
    })

    if (safety.risk === 'blocked') {
      const blocked: SkydiveQueuedAction = {
        id: `act_${randomUUID().slice(0, 8)}`,
        action: input.action,
        targetLabel: input.targetLabel.trim().slice(0, 120),
        ...(input.x === undefined ? {} : { x: Math.round(input.x) }),
        ...(input.y === undefined ? {} : { y: Math.round(input.y) }),
        windowTitle,
        risk: 'blocked',
        requiresConfirmation: true,
        reason: safety.reason,
        status: 'blocked',
        createdAt: now,
        executeAfter: now,
        outcome: safety.reason,
      }
      this.actions.push(blocked)
      this.trimActions()
      this.emitAudit('skydive-action-blocked', safety.reason)
      return blocked
    }

    if (input.x !== undefined && input.y !== undefined) {
      this.annotateHud({
        kind: this.mode === 'guide' ? 'pointer' : 'highlight-box',
        label: input.targetLabel,
        x: input.x,
        y: input.y,
        ...(this.mode === 'guide' ? {} : { width: 140, height: 42 }),
        color: safety.risk === 'high' ? '#fb7185' : '#38bdf8',
        ttlMs: 30_000,
        now,
      })
    }

    let status: SkydiveQueuedAction['status']
    let executeAfter = now
    let reason = safety.reason
    if (this.state === 'halted') {
      status = 'preempted'
      reason = 'Session is halted; call skydive_session start to resume.'
    } else if (this.mode === 'guide') {
      status = 'preview'
      reason = 'Guide mode: rendered visual HUD pointer instead of clicking.'
    } else if (this.mode === 'dry-run') {
      status = 'preview'
      reason = 'Dry-run mode: waiting for explicit confirmation before execution.'
    } else if (this.humanHoldUntil > now) {
      status = 'yielded-to-human'
      reason = 'Yielded to recent human mouse/keyboard input.'
    } else if (safety.requiresConfirmation) {
      status = 'awaiting-confirmation'
    } else if (this.mode === 'paced') {
      status = 'countdown'
      executeAfter = now + this.preActionGraceMs
      reason = `Paced co-pilot countdown (${Math.round(this.preActionGraceMs / 1000)}s steerable grace window).`
    } else {
      status = 'ready'
      executeAfter = now
    }

    const queued: SkydiveQueuedAction = {
      id: `act_${randomUUID().slice(0, 8)}`,
      action: input.action,
      targetLabel: input.targetLabel.trim().slice(0, 120),
      ...(input.x === undefined ? {} : { x: Math.round(input.x) }),
      ...(input.y === undefined ? {} : { y: Math.round(input.y) }),
      ...(input.toX === undefined ? {} : { toX: Math.round(input.toX) }),
      ...(input.toY === undefined ? {} : { toY: Math.round(input.toY) }),
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(input.hotkey === undefined ? {} : { hotkey: input.hotkey }),
      ...(input.scrollDeltaY === undefined ? {} : { scrollDeltaY: Math.round(input.scrollDeltaY) }),
      windowTitle,
      risk: safety.risk,
      requiresConfirmation: safety.requiresConfirmation,
      reason,
      status,
      createdAt: now,
      executeAfter,
    }
    this.actions.push(queued)
    this.trimActions()
    this.updatedAt = now
    return queued
  }

  /**
   * Explicitly confirm a `preview`, `countdown`, or `awaiting-confirmation` action for execution.
   * @param actionId - action identifier.
   * @param now - optional epoch milliseconds.
   * @returns updated action or `undefined` when not found / blocked.
   */
  confirmAction(actionId: string, now: number = Date.now()): SkydiveQueuedAction | undefined {
    const idx = this.actions.findIndex(item => item.id === actionId)
    if (idx < 0) return undefined
    const current = this.actions[idx]
    if (current === undefined || current.status === 'blocked' || current.status === 'executed') {
      return current
    }
    const updated: SkydiveQueuedAction = {
      ...current,
      status: 'ready',
      executeAfter: now,
      reason: 'Confirmed by operator.',
    }
    this.actions[idx] = updated
    this.updatedAt = now
    return updated
  }

  /**
   * Veto and cancel a queued action.
   * @param actionId - action identifier.
   * @param reason - optional veto explanation.
   * @param now - optional epoch milliseconds.
   * @returns updated action or `undefined`.
   */
  vetoAction(actionId: string, reason: string = 'Vetoed by operator', now: number = Date.now()): SkydiveQueuedAction | undefined {
    const idx = this.actions.findIndex(item => item.id === actionId)
    if (idx < 0) return undefined
    const current = this.actions[idx]
    if (current === undefined || current.status === 'executed') return current
    const updated: SkydiveQueuedAction = { ...current, status: 'preempted', outcome: reason }
    this.actions[idx] = updated
    this.updatedAt = now
    return updated
  }

  /**
   * Return actions ready for execution by the local PC bridge or VPS Browser Vault.
   * Automatically promotes expired `'countdown'` actions when session is `'active'`.
   * @param now - reference epoch milliseconds.
   * @returns executable actions.
   */
  pullReadyActions(now: number = Date.now()): SkydiveQueuedAction[] {
    if (this.state !== 'active' || this.humanHoldUntil > now) return []
    const ready: SkydiveQueuedAction[] = []
    for (let i = 0; i < this.actions.length; i++) {
      const current = this.actions[i]
      if (current === undefined) continue
      if (current.status === 'countdown' && current.executeAfter <= now) {
        const promoted: SkydiveQueuedAction = { ...current, status: 'ready' }
        this.actions[i] = promoted
        ready.push(promoted)
      } else if (current.status === 'ready') {
        ready.push(current)
      }
    }
    return ready
  }

  /**
   * Acknowledge that a dispatched GUI action finished executing.
   * @param actionId - action identifier.
   * @param outcome - summary string returned by the driver.
   * @param now - optional epoch milliseconds.
   * @returns updated action or `undefined`.
   */
  ackActionExecuted(actionId: string, outcome: string, now: number = Date.now()): SkydiveQueuedAction | undefined {
    const idx = this.actions.findIndex(item => item.id === actionId)
    if (idx < 0) return undefined
    const current = this.actions[idx]
    if (current === undefined) return undefined
    const updated: SkydiveQueuedAction = { ...current, status: 'executed', outcome: outcome.slice(0, 240) }
    this.actions[idx] = updated
    this.updatedAt = now
    return updated
  }

  /**
   * Process an interim or final voice transcript along the full-duplex stream.
   * Interrupts preempt queued actions even on interim slots; side-questions preserve `activeGoal`
   * with `continuePreviousTask: true`; final edits steer under latest-instruction priority.
   * @param input - transcript text and finality flag.
   * @returns classification event and updated steering state.
   */
  ingestUtterance(input: {
    readonly transcript: string
    readonly isFinal: boolean
    readonly now?: number
  }): SkydiveUtteranceResult {
    const now = input.now ?? Date.now()
    const text = input.transcript.trim()
    this.voiceSeq += 1
    const preemptedActionIds: string[] = []

    const preemptPending = (reason: string): void => {
      for (let i = 0; i < this.actions.length; i++) {
        const item = this.actions[i]
        if (item !== undefined && (item.status === 'countdown' || item.status === 'ready')) {
          this.actions[i] = { ...item, status: 'preempted', outcome: reason }
          preemptedActionIds.push(item.id)
        }
      }
    }

    let classification: SkydiveVoiceEvent['classification'] = 'interim'
    let continuePreviousTask = false

    if (INTERRUPT_PATTERN.test(text)) {
      classification = 'interrupt'
      preemptPending(`Interrupted by voice: "${text.slice(0, 64)}"`)
      if (this.state === 'active') {
        this.state = 'paused'
      }
    } else if (!input.isFinal) {
      classification = 'interim'
    } else if (SIDE_QUESTION_PATTERN.test(text) && !IMPERATIVE_EDIT_PATTERN.test(text)) {
      classification = 'side-question'
      continuePreviousTask = this.activeGoal.length > 0
      if (continuePreviousTask && this.pausedGoal === undefined) {
        this.pausedGoal = this.activeGoal
      }
      this.sideRemarkActive = true
    } else if (text.length > 0) {
      classification = 'steer'
      preemptPending(`Superseded by latest voice steering: "${text.slice(0, 64)}"`)
      this.activeGoal = text
      this.pausedGoal = undefined
      this.sideRemarkActive = false
      if (this.state === 'idle' || this.state === 'paused' || this.state === 'yielded-to-human') {
        this.state = 'active'
      }
    }

    const event: SkydiveVoiceEvent = {
      seq: this.voiceSeq,
      transcript: text,
      isFinal: input.isFinal,
      classification,
      continuePreviousTask,
      preemptedCount: preemptedActionIds.length,
      timestamp: now,
    }
    this.voiceHistory.push(event)
    while (this.voiceHistory.length > MAX_VOICE_HISTORY) {
      this.voiceHistory.shift()
    }
    this.updatedAt = now
    return {
      event,
      sessionState: this.state,
      activeGoal: this.activeGoal,
      continuePreviousTask,
      preemptedActionIds,
    }
  }

  /**
   * Handle physical human input (Human-Input-Always-Wins) or Double-Esc emergency halt.
   * @param input - device event type and optional doubleEscape flag.
   * @returns updated session snapshot.
   */
  reportHumanInput(input: {
    readonly kind: 'mouse-move' | 'mouse-click' | 'keydown'
    readonly doubleEscape?: boolean
    readonly now?: number
  }): SkydiveSessionSnapshot {
    const now = input.now ?? Date.now()
    if (input.doubleEscape === true) {
      return this.emergencyStop('double-escape', now)
    }
    this.humanHoldUntil = now + Math.max(1000, this.options.humanYieldCooldownMs)
    if (this.state === 'active') {
      this.state = 'yielded-to-human'
    }
    for (let i = 0; i < this.actions.length; i++) {
      const current = this.actions[i]
      if (current !== undefined && (current.status === 'countdown' || current.status === 'ready')) {
        this.actions[i] = { ...current, status: 'yielded-to-human', outcome: `Yielded to physical ${input.kind}` }
      }
    }
    this.updatedAt = now
    return this.snapshot(now)
  }

  /**
   * Build an immutable snapshot of the current Skydive session state.
   * @param now - reference epoch milliseconds.
   * @returns session snapshot.
   */
  snapshot(now: number = Date.now()): SkydiveSessionSnapshot {
    this.pruneExpiredHud(now)
    return {
      sessionId: this.sessionId,
      state: this.state,
      surface: this.surface,
      mode: this.mode,
      activeGoal: this.activeGoal,
      ...(this.pausedGoal === undefined ? {} : { pausedGoal: this.pausedGoal }),
      sideRemarkActive: this.sideRemarkActive,
      preActionGraceMs: this.preActionGraceMs,
      humanHoldUntil: this.humanHoldUntil,
      ...(this.lastEmergencyTrigger === undefined ? {} : { lastEmergencyTrigger: this.lastEmergencyTrigger }),
      skippedStaticFrames: this.skippedStaticFrames,
      foldedFramesCount: this.foldedFramesCount,
      estimatedTokensSaved: this.estimatedTokensSaved,
      frameArena: [...this.arena],
      foldedTimeline: [...this.foldedTimeline],
      annotations: [...this.annotations],
      actions: [...this.actions],
      recentVoice: [...this.voiceHistory],
      updatedAt: this.updatedAt,
    }
  }

  /**
   * Render compact system-prompt context summarizing the active 5-slot visual arena,
   * folded history, and latest voice steering for VLM/LLM reasoning.
   * @returns formatted Markdown block, or empty string when idle.
   */
  renderContext(): string {
    if (this.state === 'idle') return ''
    const snap = this.snapshot()
    const lines = [
      `## Skydive Live Co-Pilot (${snap.surface} · mode=${snap.mode} · state=${snap.state})`,
      `- Active goal: ${snap.activeGoal || '(none)'}${snap.sideRemarkActive ? ' [side-question active, continuePreviousTask=true]' : ''}`,
      `- Arena: ${snap.frameArena.length} active slots, ${snap.foldedFramesCount} folded frames (~${snap.estimatedTokensSaved} tokens saved), ${snap.skippedStaticFrames} static skipped`,
    ]
    if (snap.foldedTimeline.length > 0) {
      const tail = snap.foldedTimeline.slice(-4).map(span => `  - [#${span.fromSeq}..#${span.toSeq}] ${span.windowTitle}: ${span.summary}`)
      lines.push('- Folded timeline:', ...tail)
    }
    if (snap.frameArena.length > 0) {
      const active = snap.frameArena.map(slot => `  - [#${slot.seq}] ${slot.windowTitle} (${slot.width}x${slot.height}): ${slot.summary}`)
      lines.push('- Active 5-slot visual arena:', ...active)
    }
    const lastVoice = snap.recentVoice[snap.recentVoice.length - 1]
    if (lastVoice !== undefined) {
      lines.push(`- Latest voice (${lastVoice.classification}): "${lastVoice.transcript}"`)
    }
    return lines.join('\n')
  }
}
