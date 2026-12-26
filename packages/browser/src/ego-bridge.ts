/**
 * Ego-Linux browser fusion layer: native CDP `Accessibility.getFullAXTree` compact refs,
 * isolated Task Spaces with persistent anti-detect fingerprint profiles, restart checkpointing,
 * human handoff/takeover state machine, and cross-platform Linux/macOS `keyboardPasteShortcut()`.
 * @module @nyx-os/browser/ego-bridge
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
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

export const TASK_SPACE_CHECKPOINT_VERSION = 1

export interface TaskSpaceCheckpoint {
  readonly version?: number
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

  private dirKey(taskId: string): string {
    const prefix = taskId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'task'
    const digest = createHash('sha256').update(taskId).digest('hex').slice(0, 16)
    return `${prefix}-${digest}`
  }

  private checkpointPath(taskId: string): string {
    return join(this.rootDir, 'task-spaces', this.dirKey(taskId), 'checkpoint.json')
  }

  private validateCheckpoint(raw: unknown, expectedTaskId: string): TaskSpaceCheckpoint | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined
    const obj = raw as Record<string, unknown>
    if (obj.version !== undefined && obj.version !== TASK_SPACE_CHECKPOINT_VERSION) return undefined
    if (obj.taskId !== expectedTaskId) return undefined
    if (typeof obj.profileDir !== 'string' || typeof obj.currentUrl !== 'string') return undefined
    if (typeof obj.activeStep !== 'number' || !Number.isFinite(obj.activeStep)) return undefined
    if (obj.takeoverState !== 'agent' && obj.takeoverState !== 'handoff_requested' && obj.takeoverState !== 'human_control') return undefined
    const expectedRoot = resolve(this.rootDir, 'task-spaces', this.dirKey(expectedTaskId))
    const resolvedProfile = resolve(obj.profileDir)
    if (!resolvedProfile.startsWith(expectedRoot)) return undefined
    return obj as unknown as TaskSpaceCheckpoint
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
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
        const loaded = this.validateCheckpoint(parsed, taskId)
        if (loaded !== undefined) {
          this.spaces.set(taskId, loaded)
          return loaded
        }
      } catch {
        // Fall through to recreate a clean checkpoint if disk JSON is corrupt.
      }
    }
    const key = this.dirKey(taskId)
    const stealthProfile = createStealthProfile({
      seed: `task-space:${taskId}`,
      ...stealthOptions,
    })
    const cp: TaskSpaceCheckpoint = {
      version: TASK_SPACE_CHECKPOINT_VERSION,
      taskId,
      profileDir: join(this.rootDir, 'task-spaces', key, 'profile'),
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
    const file = this.checkpointPath(cp.taskId)
    const dir = dirname(file)
    mkdirSync(dir, { recursive: true })
    const tmp = join(dir, `.checkpoint.${randomBytes(6).toString('hex')}.tmp`)
    const persisted: TaskSpaceCheckpoint = { ...cp, version: TASK_SPACE_CHECKPOINT_VERSION }
    writeFileSync(tmp, JSON.stringify(persisted, null, 2), 'utf8')
    renameSync(tmp, file)
    this.spaces.set(cp.taskId, persisted)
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
