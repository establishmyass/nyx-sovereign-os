/**
 * @nyx-os/skydive — Full-duplex voice + screen co-pilot HCI engine,
 * 5-slot state arena, HUD annotations, 2-stage Sentinel safety gate, and HMAC bridge routes.
 * @module @nyx-os/skydive
 */

import {
  BaseNyxService,
  defineTool,
  readBoundedBody,
  verifyHmacOrBearer,
  writeJson,
  type CredentialsVault,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import { verifyMeshHeartbeatAuth } from '@nyx-os/mesh'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { SkydiveEngine } from './engine.ts'
import type {
  SkydiveGuiActionKind,
  SkydiveHudAnnotation,
  SkydiveHudKind,
  SkydiveMode,
  SkydiveQueuedAction,
  SkydiveSessionSnapshot,
  SkydiveSurface,
  SkydiveUtteranceResult,
} from './types.ts'

export type * from './types.ts'
export { SkydiveEngine, type SkydiveEngineOptions } from './engine.ts'
export { assessSkydiveActionSafety } from './safety.ts'

const SKYDIVE_CONTEXT_ORDER = 147
const SURFACES = ['pc-desktop', 'vps-browser-vault'] as const
const MODES = ['guide', 'dry-run', 'paced', 'turbo'] as const
const HUD_KINDS = ['pointer', 'highlight-box', 'arrow', 'step-badge', 'note'] as const
const ACTION_KINDS = ['click', 'double_click', 'right_click', 'drag', 'type', 'hotkey', 'scroll', 'wait'] as const

export interface NyxSkydiveOptions {
  readonly defaultSurface?: SkydiveSurface
  readonly defaultMode?: SkydiveMode
  readonly preActionGraceMs?: number
  readonly arenaCapacity?: number
  readonly humanYieldCooldownMs?: number
  readonly bridgeSecretRef?: string
  readonly fallbackSecretRef?: string
  readonly maxBodyBytes?: number
  readonly registerTools?: boolean
  readonly injectContext?: boolean
}

export interface SkydiveVisualFrame {
  readonly mimeType: string
  readonly imageBase64: string
  readonly windowTitle: string
  readonly capturedAt: number
}

export interface SkydiveCopilotDecision {
  readonly reply: string
  readonly annotations?: readonly {
    readonly kind: SkydiveHudKind
    readonly label: string
    readonly x: number
    readonly y: number
    readonly width?: number
    readonly height?: number
    readonly color?: string
  }[]
  readonly proposedAction?: {
    readonly action: SkydiveGuiActionKind
    readonly targetLabel: string
    readonly x?: number
    readonly y?: number
    readonly text?: string
    readonly hotkey?: string
  }
}

export type SkydiveCopilotBrain = (ctx: {
  readonly snapshot: SkydiveSessionSnapshot
  readonly arenaContext: string
  readonly visualFrame: SkydiveVisualFrame | null
  readonly prompt?: string
}) => Promise<SkydiveCopilotDecision>

export class NyxSkydiveService extends BaseNyxService {
  private readonly opts: NyxSkydiveOptions
  private readonly engine: SkydiveEngine
  private readonly disposers: Disposer[] = []
  private latestVisualFrame: SkydiveVisualFrame | null = null
  private copilotBrain: SkydiveCopilotBrain | undefined
  private lastCopilotReply = ''

  constructor(options: NyxSkydiveOptions = {}) {
    super('skydive')
    this.opts = options
    this.engine = new SkydiveEngine({
      defaultSurface: options.defaultSurface ?? 'pc-desktop',
      defaultMode: options.defaultMode ?? 'paced',
      preActionGraceMs: options.preActionGraceMs ?? 2500,
      arenaCapacity: options.arenaCapacity ?? 5,
      humanYieldCooldownMs: options.humanYieldCooldownMs ?? 4000,
      onAuditEvent: ({ sessionId, decision, reason }) => {
        const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
        if (sentinel !== undefined) {
          sentinel.recordAudit({
            sessionId,
            toolName: 'nyx_skydive',
            decision,
            actor: 'skydive',
            reason,
          })
        }
      },
    })
  }

  private resolveSecret(refName: string): string | undefined {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    return vault !== undefined ? vault.resolve(refName) : process.env[refName]
  }

  private resolveBridgeSecret(): string | undefined {
    const primary = this.resolveSecret(this.opts.bridgeSecretRef ?? 'SOVEREIGN_MESH_SECRET')
    if (primary !== undefined && primary.length > 0) return primary
    const fallbackRef = this.opts.fallbackSecretRef ?? 'SOVEREIGN_INBOUND_SECRET'
    if (fallbackRef.length > 0) {
      const fb = this.resolveSecret(fallbackRef)
      if (fb !== undefined && fb.length > 0) return fb
    }
    return undefined
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)

    const http = kernel.get<NyxHttpServer>('http')
    if (http !== undefined) {
      for (const routePath of ['/nyx/skydive/bridge', '/sovereign/skydive/bridge']) {
        this.disposers.push(http.register({
          kind: 'exact',
          method: 'POST',
          path: routePath,
          auth: 'anonymous',
          handler: async (req, res) => {
            const rawBody = await readBoundedBody(req, this.opts.maxBodyBytes ?? 4_194_304)
            if (rawBody === undefined) {
              writeJson(res, 413, { ok: false, error: 'payload_too_large' })
              return
            }
            const secret = this.resolveBridgeSecret()
            const sig = typeof req.headers['x-nyx-signature'] === 'string'
              ? req.headers['x-nyx-signature']
              : (typeof req.headers['x-sovereign-signature'] === 'string' ? req.headers['x-sovereign-signature'] : undefined)
            const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
            const ok = verifyHmacOrBearer(secret, rawBody, sig, auth)
              || verifyMeshHeartbeatAuth(secret, rawBody, sig, auth)
            if (!ok) {
              writeJson(res, 401, { ok: false, error: 'unauthorized' })
              return
            }
            let payload: Record<string, unknown>
            try {
              const parsed: unknown = JSON.parse(rawBody.toString('utf8'))
              if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                writeJson(res, 400, { ok: false, error: 'invalid_json_object' })
                return
              }
              payload = parsed as Record<string, unknown>
            } catch {
              writeJson(res, 400, { ok: false, error: 'invalid_json' })
              return
            }
            const op = typeof payload.op === 'string' ? payload.op : 'pull'
            if (op === 'frame') {
              const result = this.ingestFrame({
                surface: 'pc-desktop',
                windowTitle: typeof payload.windowTitle === 'string' ? payload.windowTitle : 'Desktop',
                width: typeof payload.width === 'number' ? payload.width : 1920,
                height: typeof payload.height === 'number' ? payload.height : 1080,
                digest: typeof payload.digest === 'string' ? payload.digest : String(Date.now()),
                summary: typeof payload.summary === 'string' ? payload.summary : '',
                cursorX: typeof payload.cursorX === 'number' ? payload.cursorX : 0,
                cursorY: typeof payload.cursorY === 'number' ? payload.cursorY : 0,
                ...(typeof payload.imageBase64 === 'string' ? { imageBase64: payload.imageBase64 } : {}),
                ...(typeof payload.mimeType === 'string' ? { mimeType: payload.mimeType } : {}),
              })
              writeJson(res, 200, { ok: true, result, readyActions: this.pullReadyActions() })
              return
            }
            if (op === 'human_input') {
              const kind = payload.kind === 'mouse-click' || payload.kind === 'keydown' ? payload.kind : 'mouse-move'
              const snap = this.reportHumanInput({ kind, doubleEscape: payload.doubleEscape === true })
              writeJson(res, 200, { ok: true, state: snap.state })
              return
            }
            if (op === 'ack' && typeof payload.actionId === 'string') {
              const updated = this.ackActionExecuted(
                payload.actionId,
                typeof payload.outcome === 'string' ? payload.outcome : 'done',
              )
              writeJson(res, 200, { ok: true, updated: updated ?? null })
              return
            }
            writeJson(res, 200, {
              ok: true,
              readyActions: this.pullReadyActions(),
              annotations: this.snapshot().annotations,
              state: this.snapshot().state,
            })
          },
        }))
      }
    }

    if (this.opts.injectContext !== false) {
      const prompts = kernel.get<SystemPromptRegistry>('prompts')
      if (prompts !== undefined) {
        this.disposers.push(prompts.registerContext({
          name: 'nyx:skydive-live',
          order: SKYDIVE_CONTEXT_ORDER,
          render: () => this.engine.renderContext(),
        }))
      }
    }

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'skydive_session',
            description: 'Control the full-duplex Skydive co-pilot session (start, set_mode, pause, resume, stop, status).',
            parameters: {
              op: { type: 'string', required: true, enum: ['start', 'set_mode', 'pause', 'resume', 'stop', 'status'] },
              surface: { type: 'string', enum: SURFACES },
              mode: { type: 'string', enum: MODES },
              goal: { type: 'string' },
            },
            execute: (args) => {
              let snap: SkydiveSessionSnapshot
              if (args.op === 'start') {
                snap = this.startSession({
                  ...(typeof args.surface === 'string' ? { surface: args.surface as SkydiveSurface } : {}),
                  ...(typeof args.mode === 'string' ? { mode: args.mode as SkydiveMode } : {}),
                  goal: typeof args.goal === 'string' && args.goal.trim().length > 0 ? args.goal : 'Interactive co-pilot session',
                })
              } else if (args.op === 'set_mode' && typeof args.mode === 'string') {
                snap = this.setMode(args.mode as SkydiveMode)
              } else if (args.op === 'pause') {
                snap = this.pause()
              } else if (args.op === 'resume') {
                snap = this.resume()
              } else if (args.op === 'stop') {
                snap = this.emergencyStop('console-button')
              } else {
                snap = this.snapshot()
              }
              return {
                sessionId: snap.sessionId,
                state: snap.state,
                surface: snap.surface,
                mode: snap.mode,
                activeGoal: snap.activeGoal,
                sideRemarkActive: snap.sideRemarkActive,
                skippedStaticFrames: snap.skippedStaticFrames,
                foldedFramesCount: snap.foldedFramesCount,
                estimatedTokensSaved: snap.estimatedTokensSaved,
                annotationCount: snap.annotations.length,
                pendingActionCount: snap.actions.filter(
                  item => item.status === 'preview' || item.status === 'countdown' || item.status === 'awaiting-confirmation',
                ).length,
              }
            },
          })),
          tools.register(defineTool({
            name: 'skydive_annotate_hud',
            description: 'Draw a non-intrusive visual HUD pointer, highlight box, arrow, step badge, or note over the live screen.',
            parameters: {
              kind: { type: 'string', required: true, enum: HUD_KINDS },
              label: { type: 'string', required: true },
              x: { type: 'number', required: true },
              y: { type: 'number', required: true },
              width: { type: 'number' },
              height: { type: 'number' },
              toX: { type: 'number' },
              toY: { type: 'number' },
              color: { type: 'string' },
            },
            execute: (args) => {
              const ann = this.annotateHud({
                kind: args.kind as SkydiveHudKind,
                label: String(args.label ?? ''),
                x: Number(args.x ?? 0),
                y: Number(args.y ?? 0),
                ...(typeof args.width === 'number' ? { width: args.width } : {}),
                ...(typeof args.height === 'number' ? { height: args.height } : {}),
                ...(typeof args.toX === 'number' ? { toX: args.toX } : {}),
                ...(typeof args.toY === 'number' ? { toY: args.toY } : {}),
                ...(typeof args.color === 'string' ? { color: args.color } : {}),
              })
              return { id: ann.id, kind: ann.kind, label: ann.label, x: ann.x, y: ann.y, color: ann.color }
            },
          })),
          tools.register(defineTool({
            name: 'skydive_propose_action',
            description: 'Propose a GUI action guarded by mode rules (guide/dry-run/paced/turbo) and the 2-stage Sentinel safety gate.',
            parameters: {
              action: { type: 'string', required: true, enum: ACTION_KINDS },
              targetLabel: { type: 'string', required: true },
              x: { type: 'number' },
              y: { type: 'number' },
              text: { type: 'string' },
              hotkey: { type: 'string' },
              windowTitle: { type: 'string' },
            },
            execute: (args) => {
              const queued = this.proposeAction({
                action: args.action as SkydiveGuiActionKind,
                targetLabel: String(args.targetLabel ?? ''),
                ...(typeof args.x === 'number' ? { x: args.x } : {}),
                ...(typeof args.y === 'number' ? { y: args.y } : {}),
                ...(typeof args.text === 'string' ? { text: args.text } : {}),
                ...(typeof args.hotkey === 'string' ? { hotkey: args.hotkey } : {}),
                ...(typeof args.windowTitle === 'string' ? { windowTitle: args.windowTitle } : {}),
              })
              return {
                id: queued.id,
                status: queued.status,
                risk: queued.risk,
                requiresConfirmation: queued.requiresConfirmation,
                reason: queued.reason,
                executeAfter: queued.executeAfter,
              }
            },
          })),
          tools.register(defineTool({
            name: 'skydive_steer',
            description: 'Feed a voice or text mid-task steering override, interrupt, or side question into the Skydive duplex stream.',
            parameters: {
              transcript: { type: 'string', required: true },
              isFinal: { type: 'boolean' },
            },
            execute: (args) => {
              const res = this.ingestUtterance({
                transcript: String(args.transcript ?? ''),
                isFinal: typeof args.isFinal === 'boolean' ? args.isFinal : true,
              })
              return {
                classification: res.event.classification,
                sessionState: res.sessionState,
                activeGoal: res.activeGoal,
                continuePreviousTask: res.continuePreviousTask,
                preemptedCount: res.event.preemptedCount,
              }
            },
          })),
          tools.register(defineTool({
            name: 'skydive_confirm_action',
            description: 'Confirm or veto a previewed/high-risk Skydive GUI action.',
            parameters: {
              actionId: { type: 'string', required: true },
              decision: { type: 'string', required: true, enum: ['confirm', 'veto'] },
              reason: { type: 'string' },
            },
            execute: (args) => {
              const updated = args.decision === 'confirm'
                ? this.confirmAction(String(args.actionId ?? ''))
                : this.vetoAction(String(args.actionId ?? ''), typeof args.reason === 'string' ? args.reason : undefined)
              return {
                found: updated !== undefined,
                ...(updated === undefined ? {} : { status: updated.status }),
              }
            },
          })),
          tools.register(defineTool({
            name: 'skydive_vision_step',
            description: 'Analyze the live Skydive screen frame and 5-slot state arena with the vision-gui co-pilot brain, automatically drawing HUD annotations and staging mode-guarded GUI actions.',
            parameters: {
              prompt: { type: 'string' },
            },
            execute: async args => this.runVisionStep(
              typeof args.prompt === 'string' && args.prompt.trim().length > 0 ? args.prompt.trim() : undefined,
            ),
          })),
        )
      }
    }
  }

  setCopilotBrain(fn: SkydiveCopilotBrain | undefined): void {
    this.copilotBrain = fn
  }

  getLastCopilotReply(): string {
    return this.lastCopilotReply
  }

  async runVisionStep(prompt?: string): Promise<{
    ok: boolean
    reply: string
    appliedAnnotations: number
    queuedActionId?: string
    actionStatus?: string
  }> {
    if (this.copilotBrain === undefined) {
      return { ok: false, reply: 'No Skydive vision co-pilot brain configured.', appliedAnnotations: 0 }
    }
    const decision = await this.copilotBrain({
      snapshot: this.snapshot(),
      arenaContext: this.engine.renderContext(),
      visualFrame: this.latestVisualFrame,
      ...(prompt === undefined ? {} : { prompt }),
    })
    let appliedAnnotations = 0
    for (const ann of decision.annotations ?? []) {
      this.annotateHud(ann)
      appliedAnnotations += 1
    }
    let queuedActionId: string | undefined
    let actionStatus: string | undefined
    if (decision.proposedAction !== undefined && this.snapshot().state === 'active') {
      const queued = this.proposeAction(decision.proposedAction)
      queuedActionId = queued.id
      actionStatus = queued.status
    }
    this.lastCopilotReply = decision.reply
    return {
      ok: true,
      reply: decision.reply,
      appliedAnnotations,
      ...(queuedActionId === undefined ? {} : { queuedActionId }),
      ...(actionStatus === undefined ? {} : { actionStatus }),
    }
  }

  override stop(): void {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    super.stop()
  }

  startSession(input: {
    readonly surface?: SkydiveSurface
    readonly mode?: SkydiveMode
    readonly goal: string
    readonly preActionGraceMs?: number
    readonly now?: number
  }): SkydiveSessionSnapshot {
    return this.engine.startSession(input)
  }

  setMode(mode: SkydiveMode, now: number = Date.now()): SkydiveSessionSnapshot {
    return this.engine.setMode(mode, now)
  }

  pause(now: number = Date.now()): SkydiveSessionSnapshot {
    return this.engine.pause(now)
  }

  resume(now: number = Date.now()): SkydiveSessionSnapshot {
    return this.engine.resume(now)
  }

  emergencyStop(
    trigger: 'double-escape' | 'voice-stop' | 'console-button' | 'sentinel',
    now: number = Date.now(),
  ): SkydiveSessionSnapshot {
    return this.engine.emergencyStop(trigger, now)
  }

  ingestFrame(input: {
    readonly surface?: SkydiveSurface
    readonly windowTitle: string
    readonly width: number
    readonly height: number
    readonly digest: string
    readonly summary: string
    readonly cursorX?: number
    readonly cursorY?: number
    readonly imageBase64?: string
    readonly mimeType?: string
    readonly now?: number
  }): { stored: boolean; folded: boolean } {
    if (input.imageBase64 !== undefined && input.imageBase64.length > 0) {
      this.latestVisualFrame = {
        mimeType: input.mimeType ?? 'image/png',
        imageBase64: input.imageBase64,
        windowTitle: input.windowTitle,
        capturedAt: input.now ?? Date.now(),
      }
    }
    const res = this.engine.ingestFrame(input)
    return { stored: res.stored, folded: res.folded }
  }

  getLatestVisualFrame(): SkydiveVisualFrame | null {
    return this.latestVisualFrame
  }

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
    return this.engine.annotateHud(input)
  }

  clearAnnotations(): void {
    this.engine.clearAnnotations()
  }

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
    return this.engine.proposeAction(input)
  }

  confirmAction(actionId: string, now: number = Date.now()): SkydiveQueuedAction | undefined {
    return this.engine.confirmAction(actionId, now)
  }

  vetoAction(actionId: string, reason: string = 'Vetoed by operator', now: number = Date.now()): SkydiveQueuedAction | undefined {
    return this.engine.vetoAction(actionId, reason, now)
  }

  pullReadyActions(now: number = Date.now()): SkydiveQueuedAction[] {
    return this.engine.pullReadyActions(now)
  }

  ackActionExecuted(actionId: string, outcome: string, now: number = Date.now()): SkydiveQueuedAction | undefined {
    return this.engine.ackActionExecuted(actionId, outcome, now)
  }

  ingestUtterance(input: {
    readonly transcript: string
    readonly isFinal: boolean
    readonly now?: number
  }): SkydiveUtteranceResult {
    return this.engine.ingestUtterance(input)
  }

  reportHumanInput(input: {
    readonly kind: 'mouse-move' | 'mouse-click' | 'keydown'
    readonly doubleEscape?: boolean
    readonly now?: number
  }): SkydiveSessionSnapshot {
    return this.engine.reportHumanInput(input)
  }

  snapshot(now: number = Date.now()): SkydiveSessionSnapshot {
    return this.engine.snapshot(now)
  }
}
