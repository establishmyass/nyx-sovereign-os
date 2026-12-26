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

/**
 * Host-side controller for a paired Local Companion Daemon enforcing human-outranks-agent
 * safety guarantees (physical mouse move or double-Escape immediately halts agent actions).
 */
export class LocalCompanionController {
  private state: CompanionControlState = 'idle'
  private lastYieldReason: string | undefined
  private annotations: OverlayAnnotation[] = []
  private lastEscAt = 0
  private readonly deviceId: string
  private readonly os: CompanionOs

  constructor(deviceId: string, os: CompanionOs) {
    this.deviceId = deviceId
    this.os = os
  }

  startAgentSession(): CompanionSessionSnapshot {
    this.state = 'agent_active'
    this.lastYieldReason = undefined
    return this.snapshot()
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
    if (now - this.lastEscAt <= 600) {
      this.state = 'emergency_stopped'
      this.lastYieldReason = 'Emergency stopped by double-Escape.'
      this.annotations = []
      this.lastEscAt = 0
    } else {
      this.lastEscAt = now
    }
    return this.snapshot(now)
  }

  /** Guard every desktop action: refuses execution unless control state is `agent_active`. */
  assertCanAct(action: CompanionAction): void {
    if (this.state !== 'agent_active') {
      throw new Error(`Companion action "${action.kind}" blocked: control state is "${this.state}"${this.lastYieldReason ? ` (${this.lastYieldReason})` : ''}.`)
    }
  }

  setAnnotations(items: readonly OverlayAnnotation[]): CompanionSessionSnapshot {
    this.annotations = this.state === 'agent_active' ? [...items] : []
    return this.snapshot()
  }

  snapshot(now = Date.now()): CompanionSessionSnapshot {
    return {
      deviceId: this.deviceId,
      os: this.os,
      state: this.state,
      ...(this.lastYieldReason !== undefined ? { lastYieldReason: this.lastYieldReason } : {}),
      activeAnnotations: [...this.annotations],
      updatedAt: now,
    }
  }
}
