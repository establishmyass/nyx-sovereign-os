/**
 * @nyx-os/cortex — Letta/MemGPT-inspired sleep-time memory consolidation,
 * reflection dream journal, predictive-care anticipation, and unified telemetry.
 * @module @nyx-os/cortex
 */

import {
  BaseNyxService,
  NyxError,
  defineTool,
  type Disposer,
  type NyxKernel,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import type { NyxForgeService } from '@nyx-os/forge'
import type { NyxMemoryService } from '@nyx-os/memory'
import type { NyxMeshService } from '@nyx-os/mesh'
import type { NyxMissionsService } from '@nyx-os/missions'
import type { NyxPulseService } from '@nyx-os/pulse'
import type { NyxRouterService } from '@nyx-os/router'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { CortexStore } from './store.ts'
import type {
  AnticipationBrief,
  AnticipationSignal,
  CortexStatusSnapshot,
  DreamJournalRecord,
  DreamTrigger,
} from './types.ts'

export type * from './types.ts'
export { CortexStore } from './store.ts'

const CORTEX_CONTEXT_ORDER = 149
const UPCOMING_COMMITMENT_WINDOW_MS = 12 * 3_600_000
const STALE_MESH_NODE_MS = 6 * 3_600_000

export type DreamSynthesizer = (ctx: {
  readonly deterministicSummary: string
  readonly signals: readonly AnticipationSignal[]
  readonly pinnedMemoriesContext: string
}) => Promise<string>

export interface NyxCortexOptions {
  readonly dbPath?: string
  readonly dreamIntervalMs?: number
  readonly notifyOnScheduledDream?: boolean
  readonly injectContext?: boolean
  readonly registerTools?: boolean
}

export class NyxCortexService extends BaseNyxService {
  private readonly opts: NyxCortexOptions
  private readonly disposers: Disposer[] = []
  private storeInstance: CortexStore | undefined
  private dreamSynthesizer: DreamSynthesizer | undefined
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(options: NyxCortexOptions = {}) {
    super('cortex')
    this.opts = options
  }

  /** Attach an LLM-backed sleep-time reflection synthesizer for proactive dream digests. */
  setDreamSynthesizer(fn: DreamSynthesizer | undefined): void {
    this.dreamSynthesizer = fn
  }

  private get store(): CortexStore {
    if (this.storeInstance === undefined) {
      throw new NyxError('NyxCortexService has not been started.', 'CORTEX_UNINITIALIZED')
    }
    return this.storeInstance
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.storeInstance = new CortexStore(this.opts.dbPath ?? ':memory:')

    if (this.opts.injectContext !== false) {
      const prompts = kernel.get<SystemPromptRegistry>('prompts')
      if (prompts !== undefined) {
        this.disposers.push(prompts.registerContext({
          name: 'nyx:cortex-anticipation',
          order: CORTEX_CONTEXT_ORDER,
          render: () => this.renderAnticipationContext(),
        }))
      }
    }

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'cortex_dream',
            description: 'Tidy up as at night: sort memories, look over missions and plans, and note what stands out.',
            parameters: {
              notifyDigest: { type: 'boolean' },
            },
            execute: async args => this.runDreamCycle({
              trigger: 'tool',
              notifyDigest: args.notifyDigest === true,
            }),
          })),
          tools.register(defineTool({
            name: 'cortex_anticipate',
            description: 'See what will need attention soon: late promises, stuck missions, failing tools, the budget.',
            parameters: {},
            execute: () => this.anticipateNeeds(),
          })),
          tools.register(defineTool({
            name: 'cortex_status',
            description: 'See the state of your memory, lessons, own tools and protections.',
            parameters: {},
            execute: () => this.cognitiveStatus(),
          })),
          tools.register(defineTool({
            name: 'cortex_self_heal',
            description: 'Check the log of your actions, tidy your memory and reconnect plugins that failed.',
            parameters: {},
            execute: async () => this.runSelfHeal(),
          })),
        )
      }
    }

    const intervalMs = this.opts.dreamIntervalMs ?? 0
    if (intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.runDreamCycle({
          trigger: 'scheduled',
          notifyDigest: this.opts.notifyOnScheduledDream ?? false,
        })
      }, intervalMs)
      this.timer.unref?.()
    }
  }

  override stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.storeInstance?.close()
    this.storeInstance = undefined
    super.stop()
  }

  /** Run cross-subsystem self-healing verification: audit chain, memory compaction, and degraded MCP resync. */
  async runSelfHeal(): Promise<{
    auditChainOk: boolean
    auditEntries: number
    consolidatedMerged: number
    consolidatedPruned: number
    mcpResynced: string[]
    mcpFailed: string[]
    timestamp: number
  }> {
    const now = Date.now()
    const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
    const audit = sentinel !== undefined ? sentinel.verifyAuditChain() : { ok: true, count: 0 }
    const memory = this.kernelRef?.get<NyxMemoryService>('memory')
    const cons = memory !== undefined
      ? memory.consolidateMemories({ now })
      : { mergedDuplicates: 0, prunedStale: 0 }
    const forge = this.kernelRef?.get<NyxForgeService>('forge')
    const mcpResynced: string[] = []
    const mcpFailed: string[] = []
    if (forge !== undefined) {
      for (const srv of forge.listMcpServers()) {
        if (!srv.enabled) continue
        if (srv.lastError.length > 0 || srv.tools.length === 0) {
          try {
            const synced = await forge.syncMcpServer(srv.name)
            if (synced.lastError.length === 0) mcpResynced.push(srv.name)
            else mcpFailed.push(srv.name)
          } catch {
            mcpFailed.push(srv.name)
          }
        }
      }
    }
    return {
      auditChainOk: audit.ok,
      auditEntries: audit.count,
      consolidatedMerged: cons.mergedDuplicates,
      consolidatedPruned: cons.prunedStale,
      mcpResynced,
      mcpFailed,
      timestamp: now,
    }
  }

  anticipateNeeds(now: number = Date.now()): AnticipationBrief {
    const signals: AnticipationSignal[] = []
    const memory = this.kernelRef?.get<NyxMemoryService>('memory')
    const missions = this.kernelRef?.get<NyxMissionsService>('missions')
    const forge = this.kernelRef?.get<NyxForgeService>('forge')
    const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
    const mesh = this.kernelRef?.get<NyxMeshService>('mesh')
    const router = this.kernelRef?.get<NyxRouterService>('router')

    if (memory !== undefined) {
      for (const item of memory.listCommitments('open')) {
        if (item.dueAt === undefined) continue
        // Its words came out of a mail or a page, so they stay out of the prompt. That it is due does not.
        const name = this.kernelRef?.get<NyxSentinelService>('sentinel')?.isFromOutside(item.id) === true ? 'something that you wrote down from a mail or a page' : `"${item.title}"`
        if (item.dueAt < now) {
          signals.push({
            severity: 'urgent',
            category: 'commitment',
            summary: `Overdue commitment: ${name}`,
            recommendedAction: `Remind owner or mark ${item.id} complete via memory_commitment_done.`,
          })
        } else if (item.dueAt - now <= UPCOMING_COMMITMENT_WINDOW_MS) {
          signals.push({
            severity: 'attention',
            category: 'commitment',
            summary: `Upcoming commitment (<12h): ${name}`,
            recommendedAction: `Prepare check-in ahead of ${new Date(item.dueAt).toISOString()}.`,
          })
        }
      }
    }

    if (missions !== undefined) {
      for (const mission of missions.listMissions('blocked')) {
        signals.push({
          severity: 'urgent',
          category: 'mission',
          summary: `Blocked mission: "${mission.title}" — ${mission.blockerReason || 'awaiting decision'}`,
          recommendedAction: `Request owner decision or resolve blocker for ${mission.id}.`,
        })
      }
    }

    if (forge !== undefined) {
      const health = forge.healthAudit()
      if (health.quarantinedTools.length > 0) {
        signals.push({
          severity: 'attention',
          category: 'forge',
          summary: `Quarantined drifting tool(s): ${health.quarantinedTools.join(', ')}`,
          recommendedAction: 'Inspect lastError with forge_list_tools and repair or delete.',
        })
      }
      if (health.driftingTools.length > 0) {
        const unquarantined = health.driftingTools.filter(name => !health.quarantinedTools.includes(name))
        if (unquarantined.length > 0) {
          signals.push({
            severity: 'info',
            category: 'forge',
            summary: `Elevated failure rate on forged tool(s): ${unquarantined.join(', ')}`,
            recommendedAction: 'Review reliability metrics with forge_health_audit.',
          })
        }
      }
    }

    if (sentinel !== undefined) {
      for (const taint of sentinel.taintStatus()) {
        if (taint.suspicious) {
          signals.push({
            severity: 'urgent',
            category: 'security',
            summary: `Suspicious CaMeL taint in session ${taint.sessionId} from ${taint.sourceTool} (${taint.matchedRule ?? 'heuristic'})`,
            recommendedAction: 'Review audit chain before granting post-taint approval or clearing taint.',
          })
        }
      }
    }

    if (mesh !== undefined) {
      for (const node of mesh.listNodes()) {
        const stale = node.lastSeenAt > 0 && now - node.lastSeenAt > STALE_MESH_NODE_MS
        if (node.status === 'offline' || stale) {
          signals.push({
            severity: 'attention',
            category: 'mesh',
            summary: `Mesh node "${node.name}" (${node.id}) is offline or stale`,
            recommendedAction: 'Verify Tailscale/SSH connectivity or device heartbeat agent.',
          })
        }
      }
    }

    if (router !== undefined) {
      const daily = router.dailySummary()
      if (daily.dailyBudgetUsd > 0 && daily.remainingUsd !== null) {
        const ratio = daily.remainingUsd / daily.dailyBudgetUsd
        if (ratio < 0.15) {
          signals.push({
            severity: 'attention',
            category: 'budget',
            summary: `Daily AI budget runway low: $${daily.remainingUsd.toFixed(4)} left (${Math.round(ratio * 100)}%)`,
            recommendedAction: 'Use router_plan_cascade or shift routine checks to local $0 models.',
          })
        }
      }
    }

    const rank: Record<AnticipationSignal['severity'], number> = { urgent: 0, attention: 1, info: 2 }
    signals.sort((a, b) => rank[a.severity] - rank[b.severity])
    return { generatedAt: now, signals }
  }

  async runDreamCycle(options: {
    readonly trigger?: DreamTrigger
    readonly notifyDigest?: boolean
  } = {}): Promise<DreamJournalRecord> {
    const now = Date.now()
    const trigger: DreamTrigger = options.trigger ?? 'manual'
    const memory = this.kernelRef?.get<NyxMemoryService>('memory')
    const consolidation = memory !== undefined
      ? memory.consolidateMemories({ now })
      : { scannedCount: 0, mergedDuplicates: 0, prunedStale: 0, boostedCoreCount: 0 }

    const brief = this.anticipateNeeds(now)
    const overdueCommitments = brief.signals.filter(s => s.category === 'commitment' && s.severity === 'urgent').length
    const blockedMissions = brief.signals.filter(s => s.category === 'mission').length
    const quarantinedTools = this.kernelRef?.get<NyxForgeService>('forge')?.healthAudit().quarantinedTools.length ?? 0
    const activeTaints = this.kernelRef?.get<NyxSentinelService>('sentinel')?.taintStatus().length ?? 0
    const offlineNodes = brief.signals.filter(s => s.category === 'mesh').length

    const bullets = [
      `Consolidated memory: merged ${consolidation.mergedDuplicates} duplicate(s), pruned ${consolidation.prunedStale} stale episodic note(s), reinforced ${consolidation.boostedCoreCount} core memory entry(ies).`,
      `System sweep: ${overdueCommitments} overdue commitment(s), ${blockedMissions} blocked mission(s), ${quarantinedTools} quarantined forge tool(s), ${activeTaints} active CaMeL taint(s), ${offlineNodes} offline/stale mesh node(s).`,
    ]
    if (brief.signals.length > 0) {
      bullets.push(`Top anticipation: ${brief.signals[0]?.summary}`)
    } else {
      bullets.push('All subsystems serene and aligned; zero urgent issues detected.')
    }
    let synthesis = bullets.join(' ')
    // Nobody reads the diary of a quiet night, so a scheduled one costs nothing.
    if (this.dreamSynthesizer !== undefined && trigger !== 'scheduled') {
      try {
        const pinnedMemoriesContext = memory !== undefined ? memory.renderPinnedContext() : ''
        const reflected = (await this.dreamSynthesizer({
          deterministicSummary: synthesis,
          signals: brief.signals,
          pinnedMemoriesContext,
        })).trim()
        if (reflected.length > 0) {
          synthesis = `${synthesis}\n\n[LLM Reflection]\n${reflected}`
        }
      } catch {
        // Fallback to deterministic synthesis when LLM synthesizer is offline.
      }
    }

    const entry = this.store.appendDream({
      trigger,
      createdAt: now,
      mergedDuplicates: consolidation.mergedDuplicates,
      prunedStale: consolidation.prunedStale,
      boostedCoreCount: consolidation.boostedCoreCount,
      overdueCommitments,
      blockedMissions,
      quarantinedTools,
      activeTaints,
      offlineNodes,
      synthesis,
    })

    if (options.notifyDigest === true) {
      const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
      if (pulse !== undefined) {
        await pulse.notify({
          title: 'A look at how I\'m doing',
          body: synthesis,
          urgency: overdueCommitments > 0 || blockedMissions > 0 ? 'high' : 'low',
          source: 'cortex',
          tags: ['cortex', 'dream'],
        })
      }
    }

    return entry
  }

  listDreams(limit: number = 20): DreamJournalRecord[] {
    return this.store.listDreams(limit)
  }

  cognitiveStatus(): CortexStatusSnapshot {
    const dreamStats = this.store.stats()
    const memoryStats = this.kernelRef?.get<NyxMemoryService>('memory')?.stats() ?? null
    const taints = this.kernelRef?.get<NyxSentinelService>('sentinel')?.taintStatus() ?? []
    const reflectionCount = this.kernelRef?.get<NyxMissionsService>('missions')?.listReflections(100).length ?? 0
    const forgeHealth = this.kernelRef?.get<NyxForgeService>('forge')?.healthAudit()
    const banditArmCount = this.kernelRef?.get<NyxRouterService>('router')?.listBanditArms().length ?? 0
    const brief = this.anticipateNeeds()

    return {
      totalDreams: dreamStats.totalDreams,
      lastDreamAt: dreamStats.lastDreamAt,
      memoryStats,
      activeTaints: taints.length,
      suspiciousTaints: taints.filter(t => t.suspicious).length,
      reflectionCount,
      forgeQuarantinedCount: forgeHealth?.quarantinedTools.length ?? 0,
      forgeDriftingCount: forgeHealth?.driftingTools.length ?? 0,
      banditArmCount,
      urgentSignalCount: brief.signals.filter(s => s.severity === 'urgent').length,
      attentionSignalCount: brief.signals.filter(s => s.severity === 'attention').length,
    }
  }

  renderAnticipationContext(): string {
    const notable = this.anticipateNeeds().signals.filter(s => s.severity !== 'info').slice(0, 5)
    if (notable.length === 0) return ''
    const lines = notable.map(sig => `- [${sig.severity.toUpperCase()}:${sig.category}] ${sig.summary} (${sig.recommendedAction})`)
    return `## Cortex predictive care signals\n${lines.join('\n')}`
  }
}
