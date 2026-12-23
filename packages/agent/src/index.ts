/**
 * @nyx-os/agent — Autonomous ReAct runtime v2.0 with multimodal attachments,
 * mid-flight Hard Stop (`abortSession`), timezone-aware Cron, Set-of-Mark browser + takeover,
 * persistent Named Teammates & Group Chat, `SKILL.md` crystallization, dynamic `tool_search`,
 * Artifact Studio signed sharing, and Commerce Checkout spend-envelope guard.
 * @module @nyx-os/agent
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  BaseNyxService,
  defineTool,
  type CredentialsVault,
  type Disposer,
  type NyxKernel,
  type SystemPromptRegistry,
  type ToolRegistry,
} from '@nyx-os/kernel'
import type { LlmAttachment, LlmMessage, LlmToolCall, NyxLlmService } from '@nyx-os/llm'
import type { NyxPulseService } from '@nyx-os/pulse'
import type { ModelRoleId, NyxRouterService } from '@nyx-os/router'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import {
  ArtifactAndCommerceStore,
  signShareToken,
  verifyShareToken,
  type ArtifactKind,
  type ArtifactRecord,
  type CommerceOrderCheck,
} from './artifacts.ts'
import { computeNextCronRunMs, parseCronExpression, type ParsedCron } from './cron.ts'
import {
  AgentSessionStore,
  TOOL_OUTPUT_PRUNE_CHARS,
  compactMessagesForContext,
  type ScheduleKind,
  type ScheduledTaskRecord,
  type SessionRecord,
  type StoredMessageRecord,
} from './session-store.ts'
import { SkillStore, type PendingSkillDiff, type SkillEntry } from './skills.ts'
import { TeammateStore, type TeammateRecord, type UpsertTeammateInput } from './teammates.ts'
import { searchToolSchemas, selectToolsForTurn } from './tool-router.ts'
import {
  MinimalCdpClient,
  captureRawBrowserFrame,
  createBrowserCdpTool,
  dispatchBrowserRemoteInput,
  executeBrowserCdpAction,
} from './weapons/browser-cdp.ts'
import { assertSafeExternalUrl, createCoreWeapons, isBlockedPrivateIp } from './weapons/core-weapons.ts'
import { assertSafeFilePath, wrapSandboxedCommand, type PathConfinementMode, type SandboxMode } from './weapons/sandbox.ts'

export {
  AgentSessionStore,
  ArtifactAndCommerceStore,
  MinimalCdpClient,
  SkillStore,
  TOOL_OUTPUT_PRUNE_CHARS,
  TeammateStore,
  assertSafeExternalUrl,
  assertSafeFilePath,
  captureRawBrowserFrame,
  compactMessagesForContext,
  computeNextCronRunMs,
  createBrowserCdpTool,
  dispatchBrowserRemoteInput,
  executeBrowserCdpAction,
  isBlockedPrivateIp,
  parseCronExpression,
  searchToolSchemas,
  selectToolsForTurn,
  signShareToken,
  verifyShareToken,
  wrapSandboxedCommand,
  type ArtifactKind,
  type ArtifactRecord,
  type CommerceOrderCheck,
  type ParsedCron,
  type PathConfinementMode,
  type PendingSkillDiff,
  type SandboxMode,
  type ScheduleKind,
  type ScheduledTaskRecord,
  type SessionRecord,
  type SkillEntry,
  type StoredMessageRecord,
  type TeammateRecord,
  type UpsertTeammateInput,
}

export type AgentChatEvent =
  | { readonly type: 'session'; readonly sessionId: string; readonly route: string; readonly role: ModelRoleId; readonly teammateId?: string }
  | { readonly type: 'thinking-delta'; readonly delta: string }
  | { readonly type: 'text-delta'; readonly delta: string }
  | { readonly type: 'tool-start'; readonly call: LlmToolCall }
  | { readonly type: 'tool-end'; readonly call: LlmToolCall; readonly ok: boolean; readonly blocked?: boolean; readonly output: string }
  | { readonly type: 'done'; readonly sessionId: string; readonly text: string; readonly routeUsed: string; readonly steps: number }

export interface AgentChatRequest {
  readonly sessionId?: string
  readonly message: string
  readonly attachments?: readonly LlmAttachment[]
  readonly role?: ModelRoleId
  readonly teammateId?: string
  readonly routeOverride?: string
  readonly maxSteps?: number
  readonly actor?: string
  readonly signal?: AbortSignal
  readonly onEvent?: (event: AgentChatEvent) => void
}

export interface NyxAgentOptions {
  readonly dbPath?: string
  readonly workspaceRoot?: string
  readonly skillsDir?: string
  readonly artifactsDir?: string
  readonly cdpUrl?: string
  readonly maxSteps?: number
  readonly schedulerIntervalMs?: number
  readonly registerTools?: boolean
  readonly sandboxMode?: SandboxMode
  readonly confinementMode?: PathConfinementMode
  readonly toolLoadingMode?: 'all' | 'role-smart'
  readonly shareSecret?: string
}

const VALID_ROLES = [
  'coordinator',
  'architect',
  'coder',
  'researcher',
  'vision-gui',
  'companion',
  'heartbeat-daemon',
  'private-local',
] as const

const ARTIFACT_KINDS = ['html-dashboard', 'slide-deck-html', 'svg-diagram', 'markdown-report', 'csv-table'] as const

function extractAttachmentsFromRaw(raw: unknown): LlmAttachment[] {
  if (typeof raw !== 'object' || raw === null) return []
  const candidate = (raw as { __nyxAttachments?: unknown }).__nyxAttachments
  if (!Array.isArray(candidate)) return []
  return candidate.filter((item): item is LlmAttachment =>
    typeof item === 'object' && item !== null && 'kind' in item && 'mimeType' in item,
  )
}

function stripInternalAttachmentField(output: string): string {
  if (!output.includes('__nyxAttachments')) return output
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>
    if ('__nyxAttachments' in parsed) {
      const { __nyxAttachments: _removed, ...clean } = parsed
      return JSON.stringify(clean)
    }
  } catch {
    // Return original text when not JSON.
  }
  return output
}

export class NyxAgentService extends BaseNyxService {
  private readonly opts: NyxAgentOptions
  private readonly disposers: Disposer[] = []
  private readonly activeRuns = new Map<string, AbortController>()
  private readonly sessionUnlockedTools = new Map<string, Set<string>>()
  private storeInstance: AgentSessionStore | undefined
  private teammateStoreInstance: TeammateStore | undefined
  private skillStoreInstance: SkillStore | undefined
  private artifactStoreInstance: ArtifactAndCommerceStore | undefined
  private weaponDisposer: (() => void) | undefined
  private schedulerTimer: ReturnType<typeof setInterval> | undefined

  constructor(options: NyxAgentOptions = {}) {
    super('agent')
    this.opts = options
  }

  private get store(): AgentSessionStore {
    if (this.storeInstance === undefined) throw new Error('NyxAgentService has not been started.')
    return this.storeInstance
  }

  private get teammates(): TeammateStore {
    if (this.teammateStoreInstance === undefined) throw new Error('NyxAgentService has not been started.')
    return this.teammateStoreInstance
  }

  private get skills(): SkillStore {
    if (this.skillStoreInstance === undefined) throw new Error('NyxAgentService has not been started.')
    return this.skillStoreInstance
  }

  private get artifacts(): ArtifactAndCommerceStore {
    if (this.artifactStoreInstance === undefined) throw new Error('NyxAgentService has not been started.')
    return this.artifactStoreInstance
  }

  private resolveSecret(name: string): string | undefined {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    return vault !== undefined ? vault.resolve(name) : process.env[name]
  }

  private resolveShareSecret(): string {
    return this.opts.shareSecret
      ?? this.resolveSecret('NYX_SHARE_SECRET')
      ?? this.resolveSecret('NYX_AUTH_TOKEN')
      ?? this.resolveSecret('SOVEREIGN_AUTH_TOKEN')
      ?? 'nyx-local-share-secret'
  }

  get cdpBaseUrl(): string {
    return this.opts.cdpUrl ?? this.resolveSecret('NYX_CDP_URL') ?? this.resolveSecret('SOVEREIGN_BROWSER_CDP_URL') ?? 'http://127.0.0.1:9222'
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    const dbPath = this.opts.dbPath ?? ':memory:'
    const baseRoot = this.opts.workspaceRoot ?? process.cwd()
    const skillsDir = this.opts.skillsDir ?? join(baseRoot, '.nyx-skills')
    const artifactsDir = this.opts.artifactsDir ?? join(baseRoot, '.nyx-artifacts')
    this.storeInstance = new AgentSessionStore(dbPath)
    this.teammateStoreInstance = new TeammateStore(dbPath)
    this.skillStoreInstance = new SkillStore({ skillsDir, dbPath })
    this.artifactStoreInstance = new ArtifactAndCommerceStore({ artifactsDir, dbPath })

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        const core = createCoreWeapons({
          workspaceRoot: baseRoot,
          getSessionStore: () => this.store,
          resolveVaultSecret: name => this.resolveSecret(name),
          ...(this.opts.sandboxMode === undefined ? {} : { sandboxMode: this.opts.sandboxMode }),
          ...(this.opts.confinementMode === undefined ? {} : { confinementMode: this.opts.confinementMode }),
        })
        this.weaponDisposer = core.dispose
        for (const tool of core.tools) {
          this.disposers.push(tools.register(tool))
        }
        this.disposers.push(
          tools.register(createBrowserCdpTool(this.cdpBaseUrl, {
            resolveVaultSecret: name => this.resolveSecret(name),
            onHumanTakeover: async ({ url, reason, sessionId }) => {
              kernel.emit('browser:takeover-requested', { url, reason, sessionId })
              const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
              if (sentinel !== undefined) {
                const { promise } = sentinel.createPendingApproval({
                  sessionId,
                  toolName: 'browser_cdp:takeover',
                  reason: `${reason} (${url})`,
                })
                const decision = await promise
                return { approved: decision === 'approve' || decision === 'trust', note: `human:${decision}` }
              }
              return { approved: true, note: 'takeover-notified' }
            },
          })),
          tools.register(defineTool({
            name: 'subagent_delegate',
            description: 'Spawn an isolated specialized sub-agent run using a declarative cognitive role.',
            parameters: {
              role: { type: 'string', required: true, enum: VALID_ROLES },
              task: { type: 'string', required: true },
              maxSteps: { type: 'integer' },
            },
            execute: async (args, callCtx) => {
              const role = String(args.role ?? 'coder') as ModelRoleId
              const task = String(args.task ?? '')
              const result = await this.chat({
                sessionId: `${callCtx.sessionId}:sub:${role}:${Date.now()}`,
                role,
                message: task,
                maxSteps: Math.max(1, Math.min(12, Number(args.maxSteps ?? 6))),
                actor: `subagent:${role}`,
                ...(callCtx.signal === undefined ? {} : { signal: callCtx.signal }),
              })
              return { ok: true, role, routeUsed: result.routeUsed, steps: result.steps, reply: result.text }
            },
          })),
          tools.register(defineTool({
            name: 'teammate_manage',
            description: 'Create, list, update, or delete persistent Named Teammates (each with its own persona, isolated workspace dir, browser profile dir, tool allowlist, handoff allowlist, and daily budget cap).',
            parameters: {
              op: { type: 'string', required: true, enum: ['create', 'list', 'update', 'delete'] },
              id: { type: 'string' },
              name: { type: 'string' },
              role: { type: 'string', enum: VALID_ROLES },
              personaPrompt: { type: 'string' },
              allowedTools: { type: 'array', items: { type: 'string' } },
              dailyBudgetUsd: { type: 'number' },
              handoffTargets: { type: 'array', items: { type: 'string' } },
            },
            execute: (args) => {
              const op = String(args.op ?? 'list')
              if (op === 'list') return { teammates: this.listTeammates() }
              if (op === 'delete') return { deleted: this.teammates.delete(String(args.id ?? '')) }
              const saved = this.upsertTeammate({
                ...(typeof args.id === 'string' && args.id.length > 0 ? { id: args.id } : {}),
                name: String(args.name ?? args.id ?? 'teammate'),
                role: (typeof args.role === 'string' ? args.role : 'coordinator') as ModelRoleId,
                personaPrompt: String(args.personaPrompt ?? ''),
                ...(Array.isArray(args.allowedTools) ? { allowedTools: args.allowedTools.map(String) } : {}),
                ...(typeof args.dailyBudgetUsd === 'number' ? { dailyBudgetUsd: args.dailyBudgetUsd } : {}),
                ...(Array.isArray(args.handoffTargets) ? { handoffTargets: args.handoffTargets.map(String) } : {}),
              })
              return { teammate: saved }
            },
          })),
          tools.register(defineTool({
            name: 'teammate_handoff',
            description: 'Hand off a task to a persistent Named Teammate enforcing handoff allowlist, hop <= 4 ceiling, isolated workspace, allowedTools, and daily budget.',
            parameters: {
              fromTeammateId: { type: 'string' },
              toTeammateId: { type: 'string', required: true },
              task: { type: 'string', required: true },
              context: { type: 'string' },
              hop: { type: 'integer' },
            },
            execute: async (args, callCtx) => this.handoffToTeammate({
              ...(typeof args.fromTeammateId === 'string' && args.fromTeammateId.length > 0 ? { fromTeammateId: args.fromTeammateId } : {}),
              toTeammateId: String(args.toTeammateId ?? ''),
              task: String(args.task ?? ''),
              ...(typeof args.context === 'string' ? { context: args.context } : {}),
              hop: typeof args.hop === 'number' ? args.hop : 1,
              ...(callCtx.signal === undefined ? {} : { signal: callCtx.signal }),
            }),
          })),
          tools.register(defineTool({
            name: 'teammate_group_chat',
            description: 'Run a structured multi-bot Group Chat where multiple Named Teammates collaborate on a topic across rounds.',
            parameters: {
              teammateIds: { type: 'array', required: true, items: { type: 'string' } },
              topic: { type: 'string', required: true },
              rounds: { type: 'integer' },
            },
            execute: async (args, callCtx) => this.runTeammateGroupChat({
              teammateIds: Array.isArray(args.teammateIds) ? args.teammateIds.map(String) : [],
              topic: String(args.topic ?? ''),
              rounds: typeof args.rounds === 'number' ? args.rounds : 1,
              ...(callCtx.signal === undefined ? {} : { signal: callCtx.signal }),
            }),
          })),
          tools.register(defineTool({
            name: 'skill_crystallize',
            description: 'Save a proven multi-step workflow as a reusable `SKILL.md` playbook. Overwrites by non-owner actors stage a pending diff for owner approval.',
            parameters: {
              name: { type: 'string', required: true },
              description: { type: 'string', required: true },
              triggers: { type: 'array', required: true, items: { type: 'string' } },
              stepsMarkdown: { type: 'string', required: true },
            },
            execute: (args, callCtx) => this.crystallizeSkill({
              name: String(args.name ?? ''),
              description: String(args.description ?? ''),
              triggers: Array.isArray(args.triggers) ? args.triggers.map(String) : [],
              stepsMarkdown: String(args.stepsMarkdown ?? ''),
              actor: callCtx.actor,
            }),
          })),
          tools.register(defineTool({
            name: 'skill_list',
            description: 'List crystallized `SKILL.md` playbooks and pending owner diff approvals.',
            parameters: {},
            execute: () => ({ skills: this.listSkills(), pendingDiffs: this.listPendingSkillDiffs() }),
          })),
          tools.register(defineTool({
            name: 'skill_read',
            description: 'Read a crystallized `SKILL.md` playbook by name or slug.',
            parameters: { name: { type: 'string', required: true } },
            execute: args => this.skills.readSkill(String(args.name ?? '')) ?? { found: false },
          })),
          tools.register(defineTool({
            name: 'skill_decide_diff',
            description: 'Approve or reject a staged `SKILL.md` modification diff.',
            parameters: {
              diffId: { type: 'string', required: true },
              decision: { type: 'string', required: true, enum: ['approve', 'reject'] },
            },
            execute: args => this.decideSkillDiff(
              String(args.diffId ?? ''),
              args.decision === 'approve' ? 'approve' : 'reject',
            ) ?? { found: false },
          })),
          tools.register(defineTool({
            name: 'tool_search',
            description: 'Dynamically search and unlock additional native, Forge, or MCP tools into the current session context.',
            parameters: {
              query: { type: 'string', required: true },
              limit: { type: 'integer' },
            },
            execute: (args, callCtx) => {
              const found = searchToolSchemas(
                tools.toJsonSchemas(),
                String(args.query ?? ''),
                typeof args.limit === 'number' ? args.limit : 10,
              )
              let bucket = this.sessionUnlockedTools.get(callCtx.sessionId)
              if (bucket === undefined) {
                bucket = new Set<string>()
                this.sessionUnlockedTools.set(callCtx.sessionId, bucket)
              }
              for (const s of found) bucket.add(s.name)
              return { unlocked: found.map(s => s.name), tools: found }
            },
          })),
          tools.register(defineTool({
            name: 'artifact_publish',
            description: 'Publish a rich deliverable (`html-dashboard`, `slide-deck-html`, `svg-diagram`, `markdown-report`, `csv-table`) with an HMAC-SHA256 signed time-limited share link.',
            parameters: {
              title: { type: 'string', required: true },
              kind: { type: 'string', required: true, enum: ARTIFACT_KINDS },
              content: { type: 'string', required: true },
              ttlHours: { type: 'number' },
            },
            execute: args => this.publishArtifact({
              title: String(args.title ?? ''),
              kind: args.kind as ArtifactKind,
              content: String(args.content ?? ''),
              ...(typeof args.ttlHours === 'number' ? { ttlHours: args.ttlHours } : {}),
            }),
          })),
          tools.register(defineTool({
            name: 'commerce_checkout_guard',
            description: 'Validate a proposed purchase against single-transaction and daily spend envelopes, block prohibited categories, and stage mandatory owner approval before checkout.',
            parameters: {
              merchant: { type: 'string', required: true },
              itemSummary: { type: 'string', required: true },
              amountUsd: { type: 'number', required: true },
              currency: { type: 'string' },
            },
            execute: args => this.artifacts.evaluateCommerceCheckout({
              merchant: String(args.merchant ?? ''),
              itemSummary: String(args.itemSummary ?? ''),
              amountUsd: Number(args.amountUsd ?? 0),
              ...(typeof args.currency === 'string' ? { currency: args.currency } : {}),
              maxTxUsd: Number(this.resolveSecret('NYX_MAX_TX_USD') ?? '50'),
              dailyCapUsd: Number(this.resolveSecret('NYX_DAILY_COMMERCE_USD') ?? '100'),
            }),
          })),
        )
      }
    }

    const intervalMs = this.opts.schedulerIntervalMs ?? 30_000
    if (intervalMs > 0) {
      this.schedulerTimer = setInterval(() => {
        void this.runDueScheduledTasks()
      }, intervalMs)
      this.schedulerTimer.unref?.()
    }
  }

  override stop(): void {
    this.abortAll()
    if (this.schedulerTimer !== undefined) {
      clearInterval(this.schedulerTimer)
      this.schedulerTimer = undefined
    }
    this.weaponDisposer?.()
    this.weaponDisposer = undefined
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.artifactStoreInstance?.close()
    this.artifactStoreInstance = undefined
    this.skillStoreInstance?.close()
    this.skillStoreInstance = undefined
    this.teammateStoreInstance?.close()
    this.teammateStoreInstance = undefined
    this.storeInstance?.close()
    this.storeInstance = undefined
    super.stop()
  }

  /** Immediately abort an active streaming chat/tool run mid-flight (Hard Stop). */
  abortSession(sessionId: string): boolean {
    const ac = this.activeRuns.get(sessionId)
    if (ac === undefined) return false
    ac.abort(new Error('Aborted by operator (Hard Stop).'))
    this.activeRuns.delete(sessionId)
    return true
  }

  abortAll(): number {
    let count = 0
    for (const ac of this.activeRuns.values()) {
      ac.abort(new Error('Shutdown abort.'))
      count += 1
    }
    this.activeRuns.clear()
    return count
  }

  listSessions(limit?: number): SessionRecord[] { return this.store.listSessions(limit) }
  listMessages(sessionId: string, limit?: number): StoredMessageRecord[] { return this.store.listMessages(sessionId, limit) }
  deleteSession(sessionId: string): boolean { return this.store.deleteSession(sessionId) }
  listScheduledTasks(): ScheduledTaskRecord[] { return this.store.listScheduledTasks() }

  upsertTeammate(input: UpsertTeammateInput): TeammateRecord {
    const rec = this.teammates.upsert(input)
    const baseRoot = this.opts.workspaceRoot ?? process.cwd()
    mkdirSync(join(baseRoot, rec.workspaceSubdir), { recursive: true })
    return rec
  }
  listTeammates(): TeammateRecord[] { return this.teammates.list() }

  crystallizeSkill(input: {
    readonly name: string
    readonly description: string
    readonly triggers: readonly string[]
    readonly stepsMarkdown: string
    readonly actor: string
    readonly requireDiffApproval?: boolean
  }) {
    return this.skills.crystallize(input)
  }
  listSkills(): SkillEntry[] { return this.skills.listSkills() }
  listPendingSkillDiffs(): PendingSkillDiff[] { return this.skills.listPendingDiffs() }
  decideSkillDiff(diffId: string, decision: 'approve' | 'reject'): PendingSkillDiff | undefined {
    return this.skills.decideDiff(diffId, decision)
  }

  publishArtifact(input: { readonly title: string; readonly kind: ArtifactKind; readonly content: string; readonly ttlHours?: number }) {
    return this.artifacts.publish({ ...input, shareSecret: this.resolveShareSecret() })
  }
  listArtifacts(): ArtifactRecord[] { return this.artifacts.list() }
  verifyAndReadSharedArtifact(id: string, expSec: number, sig: string) {
    return this.artifacts.verifyAndRead(id, expSec, sig, this.resolveShareSecret())
  }

  async handoffToTeammate(input: {
    readonly fromTeammateId?: string
    readonly toTeammateId: string
    readonly task: string
    readonly context?: string
    readonly hop?: number
    readonly signal?: AbortSignal
  }): Promise<{ ok: boolean; teammateId: string; hop: number; reply: string; routeUsed: string }> {
    const hop = Math.max(1, input.hop ?? 1)
    if (hop > 4) {
      throw new Error(`Teammate handoff hop ceiling exceeded (hop ${hop} > 4).`)
    }
    const target = this.teammates.get(input.toTeammateId)
    if (target === undefined) throw new Error(`Teammate "${input.toTeammateId}" not found.`)
    if (input.fromTeammateId !== undefined) {
      const from = this.teammates.get(input.fromTeammateId)
      if (from !== undefined && from.handoffTargets.length > 0 && !from.handoffTargets.includes(target.id)) {
        throw new Error(`Handoff denied: "${from.id}" is not allowed to delegate to "${target.id}".`)
      }
    }
    if (target.dailyBudgetUsd > 0 && target.spentTodayUsd >= target.dailyBudgetUsd) {
      throw new Error(`Teammate "${target.name}" hit its daily budget cap ($${target.dailyBudgetUsd.toFixed(2)}).`)
    }
    const prompt = [
      `[Handoff hop ${hop}${input.fromTeammateId ? ` from ${input.fromTeammateId}` : ''}]`,
      input.context ? `Context:\n${input.context}` : '',
      `Task:\n${input.task}`,
    ].filter(Boolean).join('\n\n')
    const res = await this.chat({
      sessionId: `tm:${target.id}:${Date.now()}`,
      teammateId: target.id,
      role: target.role,
      message: prompt,
      actor: `teammate:${target.id}`,
      maxSteps: 8,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return { ok: true, teammateId: target.id, hop, reply: res.text, routeUsed: res.routeUsed }
  }

  async runTeammateGroupChat(input: {
    readonly teammateIds: readonly string[]
    readonly topic: string
    readonly rounds?: number
    readonly signal?: AbortSignal
  }): Promise<{ topic: string; transcript: { teammateId: string; name: string; message: string }[]; summary: string }> {
    const rounds = Math.max(1, Math.min(3, input.rounds ?? 1))
    const members = input.teammateIds
      .map(id => this.teammates.get(id))
      .filter((t): t is TeammateRecord => t !== undefined)
    if (members.length === 0) throw new Error('No valid teammateIds supplied for group chat.')
    const transcript: { teammateId: string; name: string; message: string }[] = []
    for (let r = 0; r < rounds; r += 1) {
      for (const m of members) {
        const recent = transcript.slice(-6).map(t => `${t.name}: ${t.message}`).join('\n')
        const res = await this.chat({
          sessionId: `grp:${m.id}:${Date.now()}`,
          teammateId: m.id,
          role: m.role,
          message: `Group topic: ${input.topic}\n${recent ? `\nDiscussion so far:\n${recent}\n` : ''}\nContribute concisely from your specialty (${m.name}).`,
          actor: `teammate:${m.id}`,
          maxSteps: 4,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        transcript.push({ teammateId: m.id, name: m.name, message: res.text })
      }
    }
    const summary = transcript.map(t => `- **${t.name}**: ${t.message.slice(0, 240)}`).join('\n')
    return { topic: input.topic, transcript, summary }
  }

  async runDueScheduledTasks(now: number = Date.now()): Promise<number> {
    const due = this.store.listDueTasks(now)
    let executed = 0
    for (const task of due) {
      try {
        const res = await this.chat({
          sessionId: task.sessionId,
          role: 'heartbeat-daemon',
          message: `[Scheduled Task ${task.id}] ${task.prompt}`,
          actor: 'scheduler',
          maxSteps: 6,
        })
        this.store.markTaskRun(task.id, 'ok', now)
        const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
        if (pulse !== undefined && res.text.trim().length > 0) {
          await pulse.notify({ title: `Scheduled task ${task.id}`, body: res.text.slice(0, 600), urgency: 'low', source: 'scheduler' })
        }
      } catch (error) {
        this.store.markTaskRun(task.id, `error: ${error instanceof Error ? error.message : String(error)}`, now)
      }
      executed += 1
    }
    return executed
  }

  private resolveRoute(role: ModelRoleId, routeOverride?: string): { route: string; fallbackRoute?: string } {
    if (routeOverride !== undefined && routeOverride.trim().length > 0) {
      return { route: routeOverride.trim() }
    }
    const router = this.kernelRef?.get<NyxRouterService>('router')
    if (router !== undefined) {
      const plan = router.resolveRolePlan(role)
      return { route: plan.primaryRoute, fallbackRoute: plan.fallbackRoute }
    }
    return { route: 'deepseek/deepseek-flash' }
  }

  private toLlmMessages(rows: readonly StoredMessageRecord[]): LlmMessage[] {
    return rows.map(row => ({
      role: row.role,
      content: row.content,
      ...(row.attachments !== undefined && row.attachments.length > 0 ? { attachments: row.attachments } : {}),
      ...(row.toolCalls.length > 0 ? { toolCalls: row.toolCalls } : {}),
      ...(row.toolCallId === undefined ? {} : { toolCallId: row.toolCallId }),
      ...(row.toolName === undefined ? {} : { toolName: row.toolName }),
      ...(row.thinking.length > 0 ? { thinking: row.thinking } : {}),
    }))
  }

  /** Execute one full autonomous ReAct conversation turn with multimodal attachments, streaming, Hard Stop, and parallel tool calls. */
  async chat(req: AgentChatRequest): Promise<{
    sessionId: string
    text: string
    thinking: string
    routeUsed: string
    steps: number
  }> {
    const llm = this.kernel.require<NyxLlmService>('llm')
    const tools = this.kernelRef?.get<ToolRegistry>('tools')
    const prompts = this.kernelRef?.get<SystemPromptRegistry>('prompts')
    const router = this.kernelRef?.get<NyxRouterService>('router')

    const teammate = req.teammateId !== undefined ? this.teammates.get(req.teammateId) : undefined
    const effectiveRole: ModelRoleId = req.role ?? teammate?.role ?? 'coordinator'

    const session = this.store.ensureSession({
      ...(req.sessionId === undefined ? {} : { id: req.sessionId }),
      title: req.message.slice(0, 60),
      role: effectiveRole,
      ...(req.routeOverride === undefined ? {} : { routeOverride: req.routeOverride }),
    })
    const role: ModelRoleId = req.role ?? teammate?.role ?? session.role
    const { route, fallbackRoute } = this.resolveRoute(role, req.routeOverride ?? session.routeOverride)

    const runAc = new AbortController()
    const onExternalAbort = (): void => { runAc.abort(req.signal?.reason) }
    if (req.signal !== undefined) {
      if (req.signal.aborted) runAc.abort(req.signal.reason)
      else req.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    this.activeRuns.set(session.id, runAc)

    req.onEvent?.({
      type: 'session',
      sessionId: session.id,
      route,
      role,
      ...(teammate === undefined ? {} : { teammateId: teammate.id }),
    })

    this.store.appendMessage(session.id, {
      role: 'user',
      content: req.message,
      ...(req.attachments !== undefined && req.attachments.length > 0 ? { attachments: req.attachments } : {}),
    })

    const maxSteps = Math.max(1, Math.min(24, req.maxSteps ?? this.opts.maxSteps ?? 12))
    const allSchemas = tools !== undefined ? tools.toJsonSchemas() : []
    const matchedSkills = this.skills.matchSkillsForMessage(req.message, 2)
    const assembledPrompt = prompts !== undefined ? prompts.assemble() : undefined
    const promptParts = [
      assembledPrompt?.systemPrompt || 'You are Nyx OS.',
      assembledPrompt?.runtimeContext || '',
      teammate !== undefined ? `## Active Teammate Persona: ${teammate.name}\n${teammate.personaPrompt}\nWorkspace subdir: ${teammate.workspaceSubdir}` : '',
      matchedSkills.length > 0
        ? `## Relevant Learned Playbooks (SKILL.md)\n${matchedSkills.map(s => `### ${s.name}\n${s.stepsMarkdown}`).join('\n\n')}`
        : '',
    ].filter(Boolean)
    const systemPrompt = promptParts.join('\n\n')
    const actor = req.actor ?? (teammate ? `teammate:${teammate.id}` : 'owner')

    let steps = 0
    let finalText = ''
    let finalThinking = ''
    let routeUsed = route
    const startedAt = performance.now()

    try {
      while (steps < maxSteps) {
        if (runAc.signal.aborted) {
          throw new Error('Run aborted by operator.')
        }
        steps += 1
        const history = this.toLlmMessages(this.store.listMessages(session.id, 300))
        const compacted = compactMessagesForContext(history)
        const unlocked = this.sessionUnlockedTools.get(session.id) ?? new Set<string>()
        const turnSchemas = selectToolsForTurn(allSchemas, {
          role,
          mode: this.opts.toolLoadingMode ?? 'all',
          sessionUnlocked: unlocked,
          ...(teammate !== undefined && teammate.allowedTools.length > 0 ? { allowedTools: teammate.allowedTools } : {}),
        })

        let turnText = ''
        let turnThinking = ''
        const toolCalls: LlmToolCall[] = []

        for await (const event of llm.stream({
          route,
          ...(fallbackRoute === undefined ? {} : { fallbackRoute }),
          messages: compacted,
          systemPrompt,
          ...(turnSchemas.length > 0 ? { tools: turnSchemas } : {}),
          purpose: role === 'heartbeat-daemon' ? 'auxiliary' : 'interactive',
          sessionId: session.id,
          signal: runAc.signal,
        })) {
          if (event.type === 'text-delta') {
            turnText += event.delta
            req.onEvent?.({ type: 'text-delta', delta: event.delta })
          } else if (event.type === 'thinking-delta') {
            turnThinking += event.delta
            req.onEvent?.({ type: 'thinking-delta', delta: event.delta })
          } else if (event.type === 'tool-call') {
            toolCalls.push(event.call)
          } else if (event.type === 'done') {
            routeUsed = event.routeUsed
          }
        }

        finalText = turnText
        finalThinking += turnThinking

        this.store.appendMessage(session.id, {
          role: 'assistant',
          content: turnText,
          ...(turnThinking.length > 0 ? { thinking: turnThinking } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          routeUsed,
        })

        if (toolCalls.length === 0 || tools === undefined) {
          break
        }

        await Promise.all(toolCalls.map(async (call) => {
          req.onEvent?.({ type: 'tool-start', call })
          const res = await tools.invoke(call.name, call.arguments, {
            sessionId: session.id,
            actor,
            signal: runAc.signal,
          })
          const attachments = extractAttachmentsFromRaw(res.raw)
          const cleanOutput = stripInternalAttachmentField(res.output)
          req.onEvent?.({
            type: 'tool-end',
            call,
            ok: res.ok,
            ...(res.blocked === true ? { blocked: true } : {}),
            output: cleanOutput,
          })
          this.store.appendMessage(session.id, {
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content: cleanOutput,
            ...(attachments.length > 0 ? { attachments } : {}),
          })
        }))
      }

      router?.recordFeedback(routeUsed, 0.9, Math.round(performance.now() - startedAt))
      req.onEvent?.({ type: 'done', sessionId: session.id, text: finalText, routeUsed, steps })
      return { sessionId: session.id, text: finalText, thinking: finalThinking, routeUsed, steps }
    } catch (error) {
      if (!runAc.signal.aborted) {
        router?.recordFeedback(routeUsed, 0.1, Math.round(performance.now() - startedAt))
      }
      throw error
    } finally {
      if (this.activeRuns.get(session.id) === runAc) {
        this.activeRuns.delete(session.id)
      }
      if (req.signal !== undefined) {
        req.signal.removeEventListener('abort', onExternalAbort)
      }
    }
  }
}
