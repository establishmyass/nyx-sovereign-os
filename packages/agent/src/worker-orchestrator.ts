/**
 * Grokbot-style Non-Blocking Main Chat + Async Background Worker Orchestrator
 * with Mid-Run Steering, Family-style Shared-Home Sub-Bots, RCR-Router role-conditioned
 * context filtering, and AGENTCAP capability token binding.
 * @module @nyx-os/agent/worker-orchestrator
 */

import { randomUUID } from 'node:crypto'
import type { CapabilityToken } from '@nyx-os/sentinel'

export type WorkerStatus = 'queued' | 'running' | 'paused_for_human' | 'completed' | 'failed' | 'cancelled'

export interface FamilySubBotProfile {
  readonly botId: string
  readonly name: string
  readonly role: string
  readonly mission: string
  /** Shared home: all family bots share memory root, workspace root, and browser pool. */
  readonly sharedHome: {
    readonly memoryNamespace: string
    readonly workspaceRoot: string
    readonly browserPoolId: string
  }
  /** Role-conditioned keywords used by RCR-Router to filter relevant context slices. */
  readonly contextKeywords: readonly string[]
  readonly capabilityToken?: CapabilityToken
  readonly createdAt: number
}

export interface BackgroundWorkerState {
  readonly workerId: string
  readonly botId: string
  readonly goal: string
  readonly status: WorkerStatus
  readonly progressNote: string
  readonly steeringQueue: readonly string[]
  readonly startedAt: number
  readonly updatedAt: number
  readonly resultSummary?: string
  readonly error?: string
}

export type WorkerRunner = (ctx: {
  readonly workerId: string
  readonly bot: FamilySubBotProfile
  readonly goal: string
  readonly drainSteering: () => string[]
  readonly updateProgress: (note: string) => void
  readonly signal: AbortSignal
}) => Promise<string>

/**
 * RCR-Router (Role-Conditioned Context Router): selects only context chunks relevant
 * to a sub-bot's declared role & keywords within a token budget.
 */
export function filterRoleConditionedContext(
  chunks: readonly { readonly id: string; readonly text: string; readonly pinned?: boolean }[],
  bot: FamilySubBotProfile,
  maxChars = 12_000,
): { readonly id: string; readonly text: string }[] {
  const budget = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 12_000
  const kw = bot.contextKeywords.map(k => k.trim().toLowerCase()).filter(Boolean)
  const scored = chunks.map(chunk => {
    const lower = chunk.text.toLowerCase()
    const hits = kw.reduce((acc, word) => acc + (lower.includes(word) ? 1 : 0), 0)
    return { chunk, score: (chunk.pinned ? 100 : 0) + hits }
  })
  scored.sort((a, b) => b.score - a.score)
  const out: { readonly id: string; readonly text: string }[] = []
  let used = 0
  for (const { chunk, score } of scored) {
    if (score === 0 && (kw.length > 0 || out.length > 0)) continue
    if (used + chunk.text.length > budget) continue
    out.push({ id: chunk.id, text: chunk.text })
    used += chunk.text.length
  }
  return out
}

const MAX_RETAINED_WORKERS = 200

function isTerminalStatus(status: WorkerStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export class FamilyWorkerOrchestrator {
  private readonly bots = new Map<string, FamilySubBotProfile>()
  private readonly workers = new Map<string, BackgroundWorkerState>()
  private readonly steeringQueues = new Map<string, string[]>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly listeners = new Set<(state: BackgroundWorkerState) => void>()

  /** Main bot co-creates a family sub-bot sharing the same home (memory, workspace, browser). */
  registerSubBot(profile: Omit<FamilySubBotProfile, 'createdAt'>, now = Date.now()): FamilySubBotProfile {
    const full: FamilySubBotProfile = { ...profile, createdAt: now }
    this.bots.set(full.botId, full)
    return full
  }

  listSubBots(): FamilySubBotProfile[] {
    return [...this.bots.values()]
  }

  onWorkerChange(listener: (state: BackgroundWorkerState) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private pruneTerminalWorkers(): void {
    if (this.workers.size <= MAX_RETAINED_WORKERS) return
    const terminal = [...this.workers.values()]
      .filter(w => isTerminalStatus(w.status))
      .sort((a, b) => a.updatedAt - b.updatedAt)
    for (const old of terminal) {
      if (this.workers.size <= MAX_RETAINED_WORKERS) break
      this.workers.delete(old.workerId)
      this.steeringQueues.delete(old.workerId)
      this.controllers.delete(old.workerId)
    }
  }

  private emit(state: BackgroundWorkerState): void {
    this.workers.set(state.workerId, state)
    this.pruneTerminalWorkers()
    for (const fn of Array.from(this.listeners)) {
      try {
        fn(state)
      } catch {
        // Isolate listener failures so worker lifecycle updates never abort.
      }
    }
  }

  /**
   * Spawn an async background worker without blocking the main conversation.
   * Returns the initial worker state immediately while execution proceeds asynchronously.
   */
  spawnWorker(botId: string, goal: string, runner: WorkerRunner, now = Date.now()): BackgroundWorkerState {
    const bot = this.bots.get(botId)
    if (bot === undefined) {
      throw new Error(`Family sub-bot "${botId}" is not registered.`)
    }
    const workerId = `wrk_${randomUUID()}`
    const queue: string[] = []
    this.steeringQueues.set(workerId, queue)
    const controller = new AbortController()
    this.controllers.set(workerId, controller)

    const initial: BackgroundWorkerState = {
      workerId,
      botId,
      goal,
      status: 'running',
      progressNote: 'Started',
      steeringQueue: [],
      startedAt: now,
      updatedAt: now,
    }
    this.emit(initial)

    void Promise.resolve()
      .then(() => runner({
        workerId,
        bot,
        goal,
        drainSteering: () => {
          const cur = this.workers.get(workerId)
          if (cur === undefined || (cur.status !== 'running' && cur.status !== 'paused_for_human')) {
            return []
          }
          const items = queue.splice(0, queue.length)
          if (items.length > 0 || cur.steeringQueue.length > 0) {
            this.emit({ ...cur, steeringQueue: [], updatedAt: Date.now() })
          }
          return items
        },
        updateProgress: (note: string) => {
          const cur = this.workers.get(workerId)
          if (cur !== undefined && cur.status === 'running') {
            this.emit({ ...cur, progressNote: note, updatedAt: Date.now() })
          }
        },
        signal: controller.signal,
      }))
      .then((summary) => {
        const cur = this.workers.get(workerId)
        if (cur !== undefined && !isTerminalStatus(cur.status)) {
          this.emit({ ...cur, status: 'completed', progressNote: 'Done', resultSummary: summary, steeringQueue: [], updatedAt: Date.now() })
        }
      })
      .catch((err: unknown) => {
        const cur = this.workers.get(workerId)
        if (cur !== undefined && !isTerminalStatus(cur.status)) {
          const message = err instanceof Error ? err.message : String(err)
          this.emit({ ...cur, status: 'failed', error: message, steeringQueue: [], updatedAt: Date.now() })
        }
      })
      .finally(() => {
        this.controllers.delete(workerId)
        this.steeringQueues.delete(workerId)
      })

    return initial
  }

  /** Inject a mid-run steering instruction into a running background worker without restarting it. */
  steerWorker(workerId: string, instruction: string, now = Date.now()): BackgroundWorkerState {
    const cur = this.workers.get(workerId)
    if (cur === undefined) throw new Error(`Worker "${workerId}" not found.`)
    if (cur.status !== 'running' && cur.status !== 'paused_for_human') {
      throw new Error(`Worker "${workerId}" is ${cur.status} and cannot be steered.`)
    }
    const queue = this.steeringQueues.get(workerId) ?? []
    queue.push(instruction)
    this.steeringQueues.set(workerId, queue)
    const next: BackgroundWorkerState = {
      ...cur,
      steeringQueue: [...queue],
      updatedAt: now,
    }
    this.emit(next)
    return next
  }

  cancelWorker(workerId: string, now = Date.now(), reason = 'Cancelled by owner'): BackgroundWorkerState {
    const cur = this.workers.get(workerId)
    if (cur === undefined) throw new Error(`Worker "${workerId}" not found.`)
    if (isTerminalStatus(cur.status)) {
      throw new Error(`Worker "${workerId}" is already ${cur.status} and cannot be cancelled.`)
    }
    this.controllers.get(workerId)?.abort()
    this.controllers.delete(workerId)
    this.steeringQueues.delete(workerId)
    const next: BackgroundWorkerState = { ...cur, status: 'cancelled', progressNote: reason, steeringQueue: [], updatedAt: now }
    this.emit(next)
    return next
  }

  /** Abort all non-terminal background workers (e.g. during emergency stop or shutdown). */
  cancelAllActive(reason = 'Cancelled by owner', now = Date.now()): number {
    let count = 0
    for (const worker of Array.from(this.workers.values())) {
      if (!isTerminalStatus(worker.status)) {
        this.cancelWorker(worker.workerId, now, reason)
        count += 1
      }
    }
    return count
  }

  getWorker(workerId: string): BackgroundWorkerState | undefined {
    return this.workers.get(workerId)
  }

  listWorkers(): BackgroundWorkerState[] {
    return [...this.workers.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }
}
