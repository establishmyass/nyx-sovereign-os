/**
 * Ego-Linux browser fusion layer: native CDP `Accessibility.getFullAXTree` compact refs,
 * isolated Task Spaces with persistent anti-detect fingerprint profiles, restart checkpointing,
 * human handoff/takeover state machine, and cross-platform Linux/macOS `keyboardPasteShortcut()`.
 * @module @nyx-os/browser/ego-bridge
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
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

const SKIPPED_NOISE_ROLES = new Set(['statictext', 'inlinetextbox', 'linebreak'])

// Strip ASCII C0/C1 control chars, Unicode bidi override chars, and Unicode tag block (U+E0000-U+E007F).
const UNSAFE_AX_CHARS = /[\p{Cc}\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu

function sanitizeAxText(raw: unknown, maxLen: number): string {
  if (raw === undefined || raw === null) return ''
  return String(raw).replace(UNSAFE_AX_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

function isProtectedField(role: string, props: readonly { readonly name?: string; readonly value?: { readonly value?: unknown } }[]): boolean {
  if (role.includes('password')) return true
  return props.some(p =>
    (p.name === 'protected' && p.value?.value === true)
    || (p.name === 'autocomplete' && typeof p.value?.value === 'string' && p.value.value.toLowerCase().includes('password'))
    || (p.name === 'inputType' && String(p.value?.value ?? '').toLowerCase() === 'password'),
  )
}

function isSafeBrowserUrl(raw: string): boolean {
  if (raw === 'about:blank') return true
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * Compress a raw CDP `Accessibility.getFullAXTree` node array into deterministic
 * short refs (`@e1`, `@e2`, ...) suitable for low-token LLM grounding.
 */
export function buildCompactAXTree(rawNodes: readonly RawCdpAXNode[], maxNodes = 250): CompactAXNode[] {
  const limit = Number.isFinite(maxNodes) ? Math.max(0, Math.min(1000, Math.floor(maxNodes))) : 250
  const out: CompactAXNode[] = []
  let seq = 1
  for (const node of rawNodes) {
    if (out.length >= limit) break
    if (node.ignored === true) continue
    const role = sanitizeAxText(node.role?.value, 40).toLowerCase()
    if (SKIPPED_NOISE_ROLES.has(role)) continue
    const name = sanitizeAxText(node.name?.value, 140)
    const props = node.properties ?? []
    const value = node.value?.value !== undefined && node.value?.value !== null && !isProtectedField(role, props)
      ? sanitizeAxText(node.value.value, 140)
      : ''
    if (!INTERACTIVE_ROLES.has(role) && name === '') continue
    const focused = props.some(p => p.name === 'focused' && p.value?.value === true)
    const disabled = props.some(p => p.name === 'disabled' && p.value?.value === true)
    out.push({
      ref: `@e${seq++}`,
      role: role || 'generic',
      name,
      ...(value !== '' ? { value } : {}),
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
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const obj = raw as Record<string, unknown>
    if (obj.version !== undefined && obj.version !== TASK_SPACE_CHECKPOINT_VERSION) return undefined
    if (obj.taskId !== expectedTaskId) return undefined
    if (typeof obj.profileDir !== 'string' || typeof obj.currentUrl !== 'string' || !isSafeBrowserUrl(obj.currentUrl)) return undefined
    if (typeof obj.activeStep !== 'number' || !Number.isSafeInteger(obj.activeStep) || obj.activeStep < 0) return undefined
    if (typeof obj.updatedAt !== 'number' || !Number.isFinite(obj.updatedAt)) return undefined
    if (obj.takeoverState !== 'agent' && obj.takeoverState !== 'handoff_requested' && obj.takeoverState !== 'human_control') return undefined
    if (obj.takeoverReason !== undefined && typeof obj.takeoverReason !== 'string') return undefined
    if (obj.stealthProfile !== undefined) {
      if (typeof obj.stealthProfile !== 'object' || obj.stealthProfile === null || Array.isArray(obj.stealthProfile)) return undefined
      if (typeof (obj.stealthProfile as Record<string, unknown>).userAgent !== 'string') return undefined
    }
    const expectedRoot = resolve(this.rootDir, 'task-spaces', this.dirKey(expectedTaskId))
    const expectedProfile = resolve(expectedRoot, 'profile')
    const resolvedProfile = resolve(obj.profileDir)
    if (resolvedProfile !== expectedProfile) return undefined
    const stat = lstatSync(resolvedProfile, { throwIfNoEntry: false })
    if (stat !== undefined) {
      if (stat.isSymbolicLink()) return undefined
      try {
        if (realpathSync(resolvedProfile) !== resolve(realpathSync(expectedRoot), 'profile')) return undefined
      } catch {
        return undefined
      }
    }
    return {
      version: TASK_SPACE_CHECKPOINT_VERSION,
      taskId: expectedTaskId,
      profileDir: expectedProfile,
      currentUrl: obj.currentUrl,
      activeStep: obj.activeStep,
      takeoverState: obj.takeoverState,
      ...(obj.takeoverReason !== undefined ? { takeoverReason: obj.takeoverReason } : {}),
      ...(obj.stealthProfile !== undefined ? { stealthProfile: obj.stealthProfile as StealthProfile } : {}),
      updatedAt: obj.updatedAt,
    }
  }

  openOrResume(
    taskId: string,
    initialUrl = 'about:blank',
    now = Date.now(),
    stealthOptions?: StealthOptions,
  ): TaskSpaceCheckpoint {
    if (!isSafeBrowserUrl(initialUrl)) {
      throw new Error(`Unsafe browser task URL "${initialUrl}". Only http:, https:, and about:blank are allowed.`)
    }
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
      profileDir: resolve(this.rootDir, 'task-spaces', key, 'profile'),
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
    if (patch.currentUrl !== undefined && !isSafeBrowserUrl(patch.currentUrl)) {
      throw new Error(`Unsafe browser task URL "${patch.currentUrl}".`)
    }
    if (patch.activeStep !== undefined && (!Number.isSafeInteger(patch.activeStep) || patch.activeStep < 0)) {
      throw new Error('Task activeStep must be a non-negative integer.')
    }
    const current = this.openOrResume(taskId, patch.currentUrl ?? 'about:blank', now)
    if (current.takeoverState !== 'agent') {
      throw new Error(`Cannot advance browser task "${taskId}" while takeoverState is "${current.takeoverState}".`)
    }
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
    if (current.takeoverState !== 'agent') {
      throw new Error(`Cannot request handoff for "${taskId}" from state "${current.takeoverState}".`)
    }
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
    if (current.takeoverState !== 'agent' && current.takeoverState !== 'handoff_requested') {
      throw new Error(`Cannot enter human takeover for "${taskId}" from state "${current.takeoverState}".`)
    }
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
    if (current.takeoverState !== 'human_control') {
      throw new Error(`Cannot return control to agent for "${taskId}" from state "${current.takeoverState}".`)
    }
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
