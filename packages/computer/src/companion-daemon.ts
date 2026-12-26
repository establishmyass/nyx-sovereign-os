/**
 * Local Companion Daemon Protocol (OpenAI Skydive / Hybrid AXTree + Delta Vision inspired):
 * - Hosted natively inside the Tauri 2 Rust desktop app (`apps/desktop`)
 * - Structured OS Accessibility Tree (AXUIElement / UIA / AT-SPI) + delta screenshot verification
 * - Zero-latency human override: physical mouse movement or `Escape x2` immediately yields control
 * - Transparent on-screen tactical overlay annotations (lock-on reticle & step captions)
 * @module @nyx-os/computer/companion-daemon
 */

export type CompanionOs = 'macos' | 'windows' | 'linux'
export type CompanionControlState = 'idle' | 'agent_active' | 'human_yielded' | 'emergency_stopped'

export interface DesktopAXElement {
  readonly id: string
  readonly role: string
  readonly title: string
  readonly appName: string
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly enabled: boolean
}

export interface OverlayAnnotation {
  readonly id: string
  readonly kind: 'reticle' | 'highlight' | 'caption'
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly label?: string
  readonly accent?: 'cyan' | 'mint' | 'crimson'
}

export interface CompanionAction {
  readonly kind: 'click_element' | 'type_text' | 'hotkey' | 'scroll' | 'capture_delta'
  readonly elementId?: string
  readonly text?: string
  readonly keys?: readonly string[]
  readonly deltaY?: number
}

export interface CompanionSessionSnapshot {
  readonly deviceId: string
  readonly os: CompanionOs
  readonly state: CompanionControlState
  readonly lastYieldReason?: string
  readonly activeAnnotations: readonly OverlayAnnotation[]
  readonly updatedAt: number
}

const MAX_OVERLAY_ANNOTATIONS = 32

function cloneAnnotation(item: OverlayAnnotation): OverlayAnnotation {
  return {
    id: String(item.id).slice(0, 64),
    kind: item.kind,
    bounds: {
      x: Number.isFinite(item.bounds.x) ? item.bounds.x : 0,
      y: Number.isFinite(item.bounds.y) ? item.bounds.y : 0,
      width: Number.isFinite(item.bounds.width) ? Math.max(0, item.bounds.width) : 0,
      height: Number.isFinite(item.bounds.height) ? Math.max(0, item.bounds.height) : 0,
    },
    ...(item.label !== undefined ? { label: String(item.label).slice(0, 120) } : {}),
    ...(item.accent !== undefined ? { accent: item.accent } : {}),
  }
}

/**
 * Host-side controller for a paired Local Companion Daemon enforcing human-outranks-agent
 * safety guarantees (physical mouse move or double-Escape immediately halts agent actions).
 */
export class LocalCompanionController {
  private state: CompanionControlState = 'idle'
  private lastYieldReason: string | undefined
  private annotations: OverlayAnnotation[] = []
  private lastEscAt: number | undefined
  private readonly deviceId: string
  private readonly os: CompanionOs

  constructor(deviceId: string, os: CompanionOs) {
    this.deviceId = deviceId
    this.os = os
  }

  startAgentSession(): CompanionSessionSnapshot {
    if (this.state === 'emergency_stopped') {
      throw new Error('Companion is emergency stopped. Call resetEmergencyStop() explicitly before starting a new agent session.')
    }
    this.state = 'agent_active'
    this.lastYieldReason = undefined
    return this.snapshot()
  }

  /** Pause active agent control cleanly without triggering emergency lock. */
  pause(reason = 'Paused by owner.', now = Date.now()): CompanionSessionSnapshot {
    if (this.state === 'agent_active') {
      this.state = 'idle'
      this.lastYieldReason = reason
      this.annotations = []
    }
    return this.snapshot(now)
  }

  /** Immediately halt companion control and require explicit human reset before resuming. */
  emergencyStop(reason = 'Emergency stopped by owner.', now = Date.now()): CompanionSessionSnapshot {
    this.state = 'emergency_stopped'
    this.lastYieldReason = reason
    this.annotations = []
    this.lastEscAt = undefined
    return this.snapshot(now)
  }

  /** Explicitly clear an emergency stop back to `idle` after human review. */
  resetEmergencyStop(now = Date.now()): CompanionSessionSnapshot {
    if (this.state === 'emergency_stopped') {
      this.state = 'idle'
      this.lastYieldReason = undefined
      this.lastEscAt = undefined
    }
    return this.snapshot(now)
  }

  /** Triggered by native Rust input hook whenever the human moves the physical mouse or types. */
  onPhysicalHumanInput(source: 'mouse_move' | 'keyboard', now = Date.now()): CompanionSessionSnapshot {
    if (this.state === 'agent_active') {
      this.state = 'human_yielded'
      this.lastYieldReason = `Yielded immediately to physical ${source}.`
      this.annotations = []
    }
    return this.snapshot(now)
  }

  /** Double-Escape within 600ms triggers an immediate hard emergency stop. */
  onEscapeKey(now = Date.now()): CompanionSessionSnapshot {
    const ts = Number.isFinite(now) ? now : Date.now()
    if (this.lastEscAt !== undefined && ts >= this.lastEscAt && ts - this.lastEscAt <= 600) {
      this.state = 'emergency_stopped'
      this.lastYieldReason = 'Emergency stopped by double-Escape.'
      this.annotations = []
      this.lastEscAt = undefined
    } else {
      this.lastEscAt = ts
    }
    return this.snapshot(ts)
  }

  /** Guard every desktop action: refuses execution unless control state is `agent_active` and action payload is well-formed. */
  assertCanAct(action: CompanionAction): void {
    if (this.state !== 'agent_active') {
      throw new Error(`Companion action "${action.kind}" blocked: control state is "${this.state}"${this.lastYieldReason ? ` (${this.lastYieldReason})` : ''}.`)
    }
    switch (action.kind) {
      case 'click_element':
        if (typeof action.elementId !== 'string' || action.elementId.trim() === '') {
          throw new Error('Companion action "click_element" requires a non-empty elementId.')
        }
        break
      case 'type_text':
        if (typeof action.text !== 'string' || action.text.length === 0) {
          throw new Error('Companion action "type_text" requires non-empty text.')
        }
        break
      case 'hotkey':
        if (!Array.isArray(action.keys) || action.keys.length === 0 || action.keys.some(k => typeof k !== 'string' || k.trim() === '')) {
          throw new Error('Companion action "hotkey" requires a non-empty keys list.')
        }
        break
      case 'scroll':
        if (typeof action.deltaY !== 'number' || !Number.isFinite(action.deltaY)) {
          throw new Error('Companion action "scroll" requires a finite deltaY.')
        }
        break
      case 'capture_delta':
        break
    }
  }

  setAnnotations(items: readonly OverlayAnnotation[]): CompanionSessionSnapshot {
    this.annotations = this.state === 'agent_active'
      ? items.slice(0, MAX_OVERLAY_ANNOTATIONS).map(cloneAnnotation)
      : []
    return this.snapshot()
  }

  snapshot(now = Date.now()): CompanionSessionSnapshot {
    return {
      deviceId: this.deviceId,
      os: this.os,
      state: this.state,
      ...(this.lastYieldReason !== undefined ? { lastYieldReason: this.lastYieldReason } : {}),
      activeAnnotations: this.annotations.map(cloneAnnotation),
      updatedAt: Number.isFinite(now) ? now : Date.now(),
    }
  }
}
