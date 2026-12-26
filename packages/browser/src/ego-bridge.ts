/**
 * Ego-Linux browser fusion layer: native CDP `Accessibility.getFullAXTree` compact refs,
 * isolated Task Spaces with persistent anti-detect fingerprint profiles, restart checkpointing,
 * human handoff/takeover state machine, and cross-platform Linux/macOS `keyboardPasteShortcut()`.
 * @module @nyx-os/browser/ego-bridge
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createStealthProfile, type StealthOptions, type StealthProfile } from './stealth.ts'

export interface CompactAXNode {
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly value?: string
  readonly focused?: boolean
  readonly disabled?: boolean
}

export interface RawCdpAXNode {
  readonly nodeId?: string
  readonly ignored?: boolean
  readonly role?: { readonly value?: unknown }
  readonly name?: { readonly value?: unknown }
  readonly value?: { readonly value?: unknown }
  readonly properties?: readonly { readonly name?: string; readonly value?: { readonly value?: unknown } }[]
}

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
  'menuitem', 'tab', 'switch', 'slider', 'option', 'heading', 'img',
])

/**
 * Compress a raw CDP `Accessibility.getFullAXTree` node array into deterministic
 * short refs (`@e1`, `@e2`, ...) suitable for low-token LLM grounding.
 */
export function buildCompactAXTree(rawNodes: readonly RawCdpAXNode[], maxNodes = 250): CompactAXNode[] {
  const out: CompactAXNode[] = []
  let seq = 1
  for (const node of rawNodes) {
    if (out.length >= maxNodes) break
    if (node.ignored === true) continue
    const role = String(node.role?.value ?? '').toLowerCase()
    const name = String(node.name?.value ?? '').trim()
    const value = node.value?.value !== undefined ? String(node.value.value) : undefined
    if (!INTERACTIVE_ROLES.has(role) && name === '') continue
    const props = node.properties ?? []
    const focused = props.some(p => p.name === 'focused' && p.value?.value === true)
    const disabled = props.some(p => p.name === 'disabled' && p.value?.value === true)
    out.push({
      ref: `@e${seq++}`,
      role: role || 'generic',
      name: name.slice(0, 140),
      ...(value !== undefined && value !== '' ? { value: value.slice(0, 140) } : {}),
      ...(focused ? { focused: true } : {}),
      ...(disabled ? { disabled: true } : {}),
    })
  }
  return out
}

export type TakeoverState = 'agent' | 'handoff_requested' | 'human_control'

export interface TaskSpaceCheckpoint {
  readonly taskId: string
  readonly profileDir: string
  readonly currentUrl: string
  readonly activeStep: number
  readonly takeoverState: TakeoverState
  readonly takeoverReason?: string
  /** Persistent, coherent fingerprint profile bound to this isolated Task Space. */
  readonly stealthProfile?: StealthProfile
  readonly updatedAt: number
}

/**
 * Isolated per-task browser space manager with disk-backed restart checkpointing,
 * deterministic per-space anti-detect identity binding, and clean `handoff` / `takeover` transitions.
 */
export class EgoTaskSpaceManager {
  private readonly rootDir: string
  private readonly spaces = new Map<string, TaskSpaceCheckpoint>()

  constructor(rootDir: string) {
    this.rootDir = rootDir
  }

  private checkpointPath(taskId: string): string {
    const safe = taskId.replace(/[^a-zA-Z0-9_-]/g, '_')
    return join(this.rootDir, 'task-spaces', safe, 'checkpoint.json')
  }

  openOrResume(
    taskId: string,
    initialUrl = 'about:blank',
    now = Date.now(),
    stealthOptions?: StealthOptions,
  ): TaskSpaceCheckpoint {
    const existing = this.spaces.get(taskId)
    if (existing !== undefined) return existing
    const file = this.checkpointPath(taskId)
    if (existsSync(file)) {
      const loaded = JSON.parse(readFileSync(file, 'utf8')) as TaskSpaceCheckpoint
      this.spaces.set(taskId, loaded)
      return loaded
    }
    const safe = taskId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const stealthProfile = createStealthProfile({
      seed: `task-space:${safe}`,
      ...stealthOptions,
    })
    const cp: TaskSpaceCheckpoint = {
      taskId,
      profileDir: join(this.rootDir, 'task-spaces', safe, 'profile'),
      currentUrl: initialUrl,
      activeStep: 0,
      takeoverState: 'agent',
      stealthProfile,
      updatedAt: now,
    }
    this.save(cp)
    return cp
  }

  advance(taskId: string, patch: { readonly currentUrl?: string; readonly activeStep?: number }, now = Date.now()): TaskSpaceCheckpoint {
    const current = this.openOrResume(taskId, patch.currentUrl ?? 'about:blank', now)
    const next: TaskSpaceCheckpoint = {
      ...current,
      currentUrl: patch.currentUrl ?? current.currentUrl,
      activeStep: patch.activeStep ?? (current.activeStep + 1),
      updatedAt: now,
    }
    this.save(next)
    return next
  }

  requestHandoff(taskId: string, reason: string, now = Date.now()): TaskSpaceCheckpoint {
    const current = this.openOrResume(taskId, 'about:blank', now)
    const next: TaskSpaceCheckpoint = {
      ...current,
      takeoverState: 'handoff_requested',
      takeoverReason: reason,
      updatedAt: now,
    }
    this.save(next)
    return next
  }

  humanTakeover(taskId: string, now = Date.now()): TaskSpaceCheckpoint {
    const current = this.openOrResume(taskId, 'about:blank', now)
    const next: TaskSpaceCheckpoint = {
      ...current,
      takeoverState: 'human_control',
      updatedAt: now,
    }
    this.save(next)
    return next
  }

  returnToAgent(taskId: string, now = Date.now()): TaskSpaceCheckpoint {
    const current = this.openOrResume(taskId, 'about:blank', now)
    const { takeoverReason: _drop, ...rest } = current
    const next: TaskSpaceCheckpoint = {
      ...rest,
      takeoverState: 'agent',
      updatedAt: now,
    }
    this.save(next)
    return next
  }

  private save(cp: TaskSpaceCheckpoint): void {
    this.spaces.set(cp.taskId, cp)
    const file = this.checkpointPath(cp.taskId)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(cp, null, 2), 'utf8')
  }
}

/**
 * Fix Linux `keyboard.paste()` shortcut: use `Control+v` on Linux/Windows and `Meta+v` only on macOS.
 */
export function keyboardPasteShortcut(platform: NodeJS.Platform = process.platform): {
  readonly modifier: 'Meta' | 'Control'
  readonly key: 'v'
  readonly combo: 'Meta+v' | 'Control+v'
} {
  if (platform === 'darwin') {
    return { modifier: 'Meta', key: 'v', combo: 'Meta+v' }
  }
  return { modifier: 'Control', key: 'v', combo: 'Control+v' }
}
