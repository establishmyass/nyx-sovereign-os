/**
 * @nyx-os/sentinel — Catastrophic guardrails, rate breaker, SHA-256 audit ledger,
 * trust leases, CaMeL taint tracking, Microsoft Spotlighting, Anti-Zombie-Agent write lock,
 * and Lethal Trifecta egress firewall.
 * @module @nyx-os/sentinel
 */

import { readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import {
  BaseNyxService,
  defineTool,
  workOf,
  type AbilityRegistry,
  type Disposer,
  type NyxKernel,
  type NyxTool,
  type NyxToolCallContext,
  type SettingsStore,
  type ToolPostExecuteEvent,
  type ToolPreExecuteDecision,
  type ToolPreExecuteRequest,
  type ToolRegistry,
  type ToolTouch,
} from '@nyx-os/kernel'
import { WorkScopes, targetOf, isLocalEdit, type ScopeTarget } from './work-scope.ts'
import { editAnswer, type Workspace } from '@nyx-os/workspace'
import { ApprovalStore, type ApprovalRecord, type ApprovalStatus } from './approval-store.ts'
import { SentinelAuditLedger } from './audit.ts'
import {
  AddressBook,
  CaMeLTaintTracker,
  detectIndirectPromptInjection,
  isExternalEgressSinkTool,
  isPrivateDataSourceTool,
  isPrivilegedSinkTool,
  isMinorStep,
  isUntrustedSourceTool,
  isHerOwnAnswer,
  lastingOf,
  spotlightUntrustedText,
  tidy,
  type Lasting,
  type SessionTaintSnapshot,
} from './camel-shield.ts'
import {
  RateCircuitBreaker,
  collectArgumentText,
  compileSentinelRules,
  describeAction,
  evaluatePolicyRules,
  matchCatastrophicBlock,
  reachesHerHome,
  redactSecrets,
  serializeArgs,
  type CompiledSentinelRule,
} from './rules.ts'
import { DEFAULT_POLICY_GROUPS, buildPolicyRules, policyActions } from './default-policy.ts'
import { PrivateWords } from './private-words.ts'
import { bareAddressesIn, filesNamedIn, goesOut, hostsIn, isThisComputer, publishes, runsFile, sendsOut, sentBeside } from './way-out.ts'
import type {
  ApprovalDecisionAction,
  AuditEntry,
  AuditVerifyResult,
  PendingImApproval,
  PolicyChoice,
  SentinelRule,
  TrustLease,
} from './types.ts'

export type * from './types.ts'
export { GENESIS_HASH, SentinelAuditLedger, computeEntryHash } from './audit.ts'
export {
  CaMeLTaintTracker,
  detectIndirectPromptInjection,
  isExternalEgressSinkTool,
  isPrivateDataSourceTool,
  isPrivilegedSinkTool,
  isUntrustedSourceTool,
  spotlightUntrustedText,
  type PromptInjectionMatch,
  type SessionTaintSnapshot,
} from './camel-shield.ts'
export type { ApprovalRecord, ApprovalStatus } from './approval-store.ts'
export {
  AUTONOMY_PRESETS,
  DEFAULT_POLICY_GROUPS,
  buildPolicyRules,
  readOwnChoices,
  readPolicy,
  resolveAutonomyPreset,
  type AutonomyPreset,
  type AutonomyPresetId,
} from './default-policy.ts'
export {
  quarantineUntrustedContent,
  type QuarantineFieldSpec,
  type QuarantineModelInvoker,
  type QuarantineSchema,
} from './quarantine.ts'
export { sendsOut } from './way-out.ts'
export {
  RateCircuitBreaker,
  SentinelConfigError,
  collectArgumentText,
  compileSentinelRules,
  describeAction,
  evaluatePolicyRules,
  matchCatastrophicBlock,
  redactSecrets,
  serializeArgs,
  type CompiledSentinelRule,
  type PolicyCallFacts,
} from './rules.ts'

/** Until the time is over, or nobody wants it any more. */
const waitFor = (ms: number, signal: AbortSignal | undefined): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted === true) { resolve(); return }
  const done = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
  const timer = setTimeout(done, ms)
  signal?.addEventListener('abort', done, { once: true })
})

export interface NyxSentinelOptions {
  readonly auditDbPath?: string
  readonly maxCallsPerWindow?: number
  readonly windowMs?: number
  readonly rules?: readonly SentinelRule[]
  /** What the owner allows, read again at each step, so a change counts at once. Goes before `rules`. */
  readonly policy?: () => readonly PolicyChoice[]
  /** Folder that rules on file paths treat as her own. */
  readonly workspaceRoot?: string
  /** Where she keeps files and runs programs. */
  readonly workspace?: Workspace
  /** Where Nyx keeps memory, keys and the owner's sign-in. */
  readonly homeDir?: string
  /** The hosts under which the app itself answers, with their ports. */
  readonly ownHosts?: () => readonly string[]
  readonly approvalsDbPath?: string
  readonly approvalTimeoutMs?: number
  /** How long a question waits when its run can go on after a restart. One day unless set. */
  readonly durableApprovalTimeoutMs?: number
  readonly trustLeaseDurationMs?: number
  readonly registerTools?: boolean
  readonly blockOnAsk?: boolean
}

export class NyxSentinelService extends BaseNyxService {
  private readonly opts: NyxSentinelOptions
  /** Workspace consent never survives a restart, a policy change or a directory replacement. */
  readonly scopes = new WorkScopes(() => {
    const policy = this.opts.policy?.().find(p => p.id === 'commands')
    if (!this.hasOfflineShell() || !policy || policy.choice === 'deny' || (policy.isOwn && policy.choice !== 'allow')) return
    return targetOf(this.opts.workspaceRoot ?? this.opts.workspace?.root)
  }, (sessionId,decision,reason)=>this.recordAudit({sessionId,decision,reason,actor:'owner',toolName:'work_scope'}))
  private compiledRules: readonly CompiledSentinelRule[]
  private compiledFor = ''
  private readonly breaker: RateCircuitBreaker
  private taintTracker = new CaMeLTaintTracker()
  private readonly addresses = new AddressBook()
  private readonly ownerWords = new Map<string, string>()
  private readonly leases = new Map<string, TrustLease>()
  /** What she typed on each site in each chat, piece by piece, and the piece that is just being judged. */
  private readonly typed = new Map<string, { readonly before: Map<string, readonly string[]>, now?: { readonly toolName: string, readonly site: string, readonly text: string } }>()
  /** Calls in this process that wait for an answer. */
  private readonly waiting = new Map<string, (status: ApprovalStatus) => void>()
  private readonly supervised = new Set<string>()
  /** Covers callbacks (e.g. handovers) where only the delegated goal's session survives. */
  supervise(session: string): () => void {
    this.supervised.add(session)
    return () => {this.supervised.delete(session)}
  }

  isWorkerSession(session: string): boolean {
    return session.includes(':sub:') || this.supervised.has(session)
  }
  private readonly scopeOffers = new Map<string, { session: string, target: ScopeTarget, valid: () => boolean }>()
  private readonly startedSteps = new Map<string, string>()
  /** Changes to files that were hers alone before. */
  private readonly cleanEdits = new Map<string, string>()
  /** Scripts that she wrote in a chat with outside text, and that send something to a place that the owner didn't name. */
  private readonly privateWords = new PrivateWords()
  /** Sites that the owner allowed private words for, in one chat. */
  private readonly approvedSites = new Map<string, Set<string>>()
  /** Conversations in which she reads what a plugin says about its own tools. That is a stranger's text too. */
  private readonly pluginWords = new Map<string, SessionTaintSnapshot>()
  private approvalStore: ApprovalStore | undefined
  private shuttingDown = false
  private readonly disposers: Disposer[] = []
  private auditLedger: SentinelAuditLedger | undefined

  constructor(options: NyxSentinelOptions = {}) {
    super('sentinel')
    this.opts = options
    this.compiledRules = compileSentinelRules(options.rules ?? [])
    this.breaker = new RateCircuitBreaker(options.maxCallsPerWindow ?? 120, options.windowMs ?? 60_000)
  }

  private get approvals(): ApprovalStore {
    if (this.approvalStore === undefined) throw new Error('NyxSentinelService has not been started.')
    return this.approvalStore
  }

  private get audit(): SentinelAuditLedger {
    if (this.auditLedger === undefined) {
      throw new Error('NyxSentinelService has not been started.')
    }
    return this.auditLedger
  }

  private async handleAskHold(
    req: ToolPreExecuteRequest,
    decisionTag: string,
    reason: string,
    next: (r: ToolPreExecuteRequest) => Promise<ToolPreExecuteDecision>,
    asName: string = req.toolName,
    offer?: ScopeTarget,
  ): Promise<ToolPreExecuteDecision> {
    reason = req.hide(reason)
    if (req.ctx.delegated || this.isWorkerSession(req.ctx.sessionId)) {
      // A worker never opens a modal, signs a decision, or borrows a parent's trust lease.
      this.recordAudit({ sessionId:req.ctx.sessionId, actor:req.ctx.actor, toolName:req.toolName, decision:'refer-to-nyx',reason:decisionTag })
      if (req.toolName==='coding_agent_step') return {allow:false, deferred:true,referred:true,args:req.args,
        reason:'No action taken. Report this requirement to Nyx or choose a permitted alternative. '+reason}
      return { allow:false, referred:true, args:req.args,
        reason:'No action taken. No approval is pending. Return the proposed work and the missing permission to Nyx now. Do not poll, retry, or switch tools to obtain permission. ask_nyx can advise on other decisions but cannot authorize this step. '+reason }
    }
    if (this.scopes.matches(req.ctx) && !asName.endsWith(ONCE)) asName += ONCE
    const { runId = '', callId = '' } = req.ctx
    const argsHash = createHash('sha256').update(JSON.stringify(req.shown)).digest('hex')
    // After a restart the same call comes back here, and its question is already on file and in the log.
    const earlier = this.approvals.forCall(runId, callId)
    if (earlier?.argsHash !== argsHash) {
      this.recordAudit({ sessionId: req.ctx.sessionId, toolName: req.toolName, decision: decisionTag, actor: req.ctx.actor, reason })
    }
    if (this.opts.blockOnAsk !== true) {
      return { allow: false, reason, args: req.args }
    }
    if (earlier !== undefined && earlier.argsHash !== argsHash) {
      return { allow: false, reason: 'This step changed after it was shown to the owner, so it did not run.', args: req.args }
    }
    const prepare = (code: string): void => {
      if (offer) this.scopeOffers.set(code, {session:req.ctx.sessionId, target:offer, valid: () =>
        !req.ctx.signal?.aborted && this.scopes.describe().target?.workspaceId === offer.workspaceId &&
        (req.toolName === 'bash_exec' || isLocalEdit(req.toolName, req.args.path, offer.root))})
    }
    if (earlier?.status === 'pending') prepare(earlier.code)
    const { approval, promise } = earlier === undefined
      ? this.createPendingApproval({
        sessionId: req.ctx.sessionId,
        toolName: asName,
        ...(offer ? { prepare } : {}),
        reason,
        detail: withHiddenNote(describeStep(kernelTool(this.kernelRef, req.toolName), req.shown, req.ctx)),
        runId,
        callId,
        argsHash,
        durable: req.ctx.durable === true,
        // Work on a goal has the time to wait for a yes. Meanwhile she works on another one.
        ...(req.ctx.sessionId.startsWith('goal:') || req.ctx.mayWait === true ? { waitMs: 86_400_000 } : {}),
      })
      : this.waitAgain(earlier)
    const status = await this.waitForDecision(approval, promise, req.ctx.signal).finally(()=>this.scopeOffers.delete(approval.code))
    if (status === 'approved') {
      if (this.takeStep(approval.code, runId, callId)) return next(req)
      return { allow: false, reason: UNCLEAR_AFTER_RESTART, args: req.args }
    }
    return { allow: false, reason: explainRefusal(status, reason), args: req.args }
  }

  /** Whether the owner said yes to this very step of this tool, and it runs now. For a tool that wants to be sure by itself. */
  hasYes({ runId = '', callId = '' }: Pick<NyxToolCallContext, 'runId' | 'callId'>, toolName: string): boolean {
    const code = this.startedSteps.get(`${runId}:${callId}`)
    const asked = code === undefined ? undefined : this.approvals.get(code)
    return asked?.status === 'started' && (asked.toolName === toolName || asked.toolName.startsWith(`${toolName}:`))
  }

  /** Only one attempt gets past this, also when two processes try. */
  private takeStep(code: string, runId: string, callId: string): boolean {
    if (!this.approvals.move(code, 'approved', 'started')) return false
    this.startedSteps.set(`${runId}:${callId}`, code)
    return true
  }

  /**
   * Ask about a step from inside its tool, because only the tool knows what will happen. `prepare` gives the exact words
   * and the name of what stands behind them. After a restart the question on file goes on, with the same words.
   * It always asks, whatever the owner allowed for other steps.
   */
  async askAboutStep(
    toolName: string,
    ctx: Pick<NyxToolCallContext, 'sessionId' | 'actor' | 'runId' | 'callId' | 'durable' | 'signal' | 'delegated'>,
    reason: string,
    prepare: () => Promise<{ readonly id: string, readonly detail: string }>,
  ): Promise<{ readonly id: string, readonly proof: string }> {
    if (ctx.delegated || this.isWorkerSession(ctx.sessionId)) {
      this.recordAudit({actor:ctx.actor,sessionId:ctx.sessionId,toolName,decision:'refer-to-nyx',reason:'requires-owner-action'})
      throw new Error('This action needs owner review. Return the requirement to Nyx. Nothing was prepared.')
    }
    const { runId = '', callId = '' } = ctx
    const earlier = this.approvals.forCall(runId, callId)
    let asked: { approval: PendingImApproval, promise: Promise<ApprovalStatus> }
    let id = earlier?.argsHash ?? ''
    if (earlier !== undefined) {
      asked = this.waitAgain(earlier)
    } else {
      const step = await prepare()
      id = step.id
      const mark = this.taintTracker.inspectSession(ctx.sessionId)
      const warning = mark === undefined ? '' : mark.suspicious
        ? ` Something Nyx read with ${mark.sourceTool} looks like an attempt to give Nyx orders. Say yes only if you asked for this yourself.`
        : ` Nyx read outside content in this chat (${mark.sourceTool}), so check that you want this.`
      this.recordAudit({ sessionId: ctx.sessionId, toolName, decision: 'ask', actor: ctx.actor, reason: `${reason}${warning}`, argsPreview: step.detail.slice(0, 200) })
      asked = this.createPendingApproval({
        sessionId: ctx.sessionId, toolName, reason: `${reason}${warning}`, detail: step.detail, runId, callId, argsHash: step.id,
        durable: ctx.durable === true, waitMs: 43_200_000,
      })
    }
    const status = await this.waitForDecision(asked.approval, asked.promise, ctx.signal)
    if (status !== 'approved') throw new Error(explainRefusal(status, reason))
    if (!this.takeStep(asked.approval.code, runId, callId)) throw new Error(UNCLEAR_AFTER_RESTART)
    return { id, proof: this.approvals.get(asked.approval.code)?.proof ?? '' }
  }

  /** Ask the owner and wait until they answer, the time is up or the signal stops it. */
  async askOwner(
    input: { sessionId: string, toolName: string, reason: string, detail?: string, runId?: string, callId?: string, durable?: boolean, waitMs?: number },
    signal?: AbortSignal,
  ): Promise<ApprovalStatus> {
    // Some device/browser callbacks only carry the session. Use the machine session as a restriction, never a grant.
    if (this.isWorkerSession(input.sessionId)) {
      this.recordAudit({actor:'worker',sessionId:input.sessionId,toolName:input.toolName,decision:'refer-to-nyx',reason:'requires-owner-action'})
      return 'denied'
    }
    // A question from inside a step goes on after a restart, when the run does. The step may have had one of its own before.
    const callId = input.callId === undefined || input.callId === '' ? '' : `${input.callId}${FROM_INSIDE}`
    const earlier = this.approvals.forCall(input.runId ?? '', callId)
    const { approval, promise } = earlier === undefined
      ? this.createPendingApproval({ ...input, callId, ...(input.waitMs === undefined ? {} : { expiresInMs: input.waitMs }) })
      : this.waitAgain(earlier)
    return this.waitForDecision(approval, promise, signal)
  }

  private async waitForDecision(
    approval: PendingImApproval,
    promise: Promise<ApprovalStatus>,
    signal: AbortSignal | undefined,
  ): Promise<ApprovalStatus> {
    const giveUp = (status: 'expired' | 'cancelled'): void => {
      if (this.approvals.move(approval.code, 'pending', status)) this.settle(approval, status)
    }
    const timer = setTimeout(() => { giveUp('expired') }, Math.max(0, approval.expiresAt - Date.now()))
    timer.unref?.()
    const onAbort = (): void => {
      // While the program shuts down, a lasting question stays open for the next start.
      if (this.shuttingDown && this.approvals.get(approval.code)?.durable === true) this.waiting.get(approval.code)?.('pending')
      else giveUp('cancelled')
    }
    if (signal?.aborted === true) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    try {
      return await promise
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private dropQuestion({ runId = '', callId = '' }: Pick<NyxToolCallContext, 'runId' | 'callId'>): void {
    // It got its yes, and then couldn't begin.
    const begun = this.startedSteps.get(`${runId}:${callId}`)
    if (begun !== undefined && this.startedSteps.delete(`${runId}:${callId}`)) this.approvals.move(begun, 'started', 'cancelled')
    if (callId === '') return
    for (const asked of [this.approvals.forCall(runId, callId), this.approvals.forCall(runId, `${callId}${FROM_INSIDE}`)]) {
      if (asked !== undefined && this.approvals.move(asked.code, 'pending', 'cancelled')) this.settle(asked, 'cancelled')
    }
  }

  /** Tell the waiting call and every screen how a question ended. */
  private settle(approval: { readonly code: string, readonly sessionId: string, readonly runId?: string }, status: ApprovalStatus): void {
    this.waiting.get(approval.code)?.(status)
    this.kernelRef?.emit('sentinel:approval-resolved', {
      code: approval.code,
      sessionId: approval.sessionId,
      runId: approval.runId ?? '',
      status,
    })
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.auditLedger = new SentinelAuditLedger(this.opts.auditDbPath ?? ':memory:')
    this.approvalStore = new ApprovalStore(this.opts.approvalsDbPath)
    this.taintTracker = new CaMeLTaintTracker(this.approvalStore)
    this.shuttingDown = false

    this.disposers.push(
      // The question from before a restart may be about something that isn't connected any more.
      kernel.on<NyxToolCallContext>('tools:missing', (ctx) => { this.dropQuestion(ctx) }),
      // Nobody needs an answer about a step of an ability that the owner just switched off.
      kernel.on('abilities:changed', () => {
        for (const { code, sessionId, runId, toolName } of this.approvals.list('pending', 1000)) {
          if (kernel.get<AbilityRegistry>('abilities')?.offReason(toolName.replace(/:.*$/, '')) !== undefined && this.approvals.move(code, 'pending', 'cancelled')) this.settle({ code, sessionId, runId }, 'cancelled')
        }
      }),
      kernel.intercept<ToolPreExecuteRequest, ToolPreExecuteDecision>('tools:pre-execute', async (req, next) => {
        const argsText = redactSecrets(serializeArgs(req.args))
        // Check the arguments whole and unmasked, with the keys that were hidden from her. The records see `shown`.
        const catastrophic = matchCatastrophicBlock(req.toolName, collectArgumentText(req.args))
        if (catastrophic !== undefined) {
          this.recordAudit({
            sessionId: req.ctx.sessionId,
            toolName: req.toolName,
            decision: 'deny',
            actor: req.ctx.actor,
            reason: catastrophic,
            argsPreview: redactSecrets(serializeArgs(req.shown)).slice(0, 200),
          })
          return { allow: false, reason: `Sentinel blocked catastrophic action: ${catastrophic}`, args: req.args }
        }

        const waitMs = this.breaker.place(workOf(req.ctx.sessionId))
        if (waitMs === undefined) {
          const reason = 'Far too many steps at once, so this one did not run. Go on with fewer, one after the other.'
          this.recordAudit({
            sessionId: req.ctx.sessionId,
            toolName: req.toolName,
            decision: 'rate-limit',
            actor: req.ctx.actor,
            reason,
          })
          return { allow: false, reason, args: req.args }
        }
        if (waitMs > 0) {
          await waitFor(waitMs, req.ctx.signal)
          if (req.ctx.signal?.aborted === true) return { allow: false, reason: 'This step was stopped before it began.', args: req.args }
        }

        const tool = kernel.get<ToolRegistry>('tools')?.get(req.toolName)
        const workspaceRoot = this.opts.workspaceRoot ?? this.opts.workspace?.root
        const isOwnPlace = this.isNyxHerself(req, tool?.runsCommands === true, workspaceRoot)
        if (isOwnPlace !== undefined) {
          this.recordAudit({ sessionId: req.ctx.sessionId, toolName: req.toolName, decision: 'deny', actor: req.ctx.actor, reason: isOwnPlace })
          return { allow: false, reason: `Sentinel denied: ${isOwnPlace}`, args: req.args }
        }
        const offline = req.toolName === 'bash_exec' && this.hasOfflineShell() && tool?.runsOffline?.(req.args) === true
        const scoped = this.scopes.matches(req.ctx)
        const local = scoped && (offline || isLocalEdit(req.toolName,req.args.path,workspaceRoot))
        // The disconnected runtime cannot deliver a message. A script examining network code can still
        // resemble a send. Only waive that heuristic inside a grant, never a deny or a custom choice.
        const rules = this.currentRules(scoped)
        const noTransport = offline && this.opts.policy?.().find(g=>g.id==='messages')?.isOwn === false
        const covered = (rule: CompiledSentinelRule): boolean => rule.action==='ask' &&
          (rule.group==='commands' || (noTransport && rule.group==='messages' && rule.sendsOut==='command'))
        const policyFor = (skipPreset: boolean) => evaluatePolicyRules(skipPreset ? rules.filter(r=>!covered(r)) : rules, req.toolName, argsText, {
          args: req.args,
          runsCommands: tool?.runsCommands === true,
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
          ...(this.opts.workspace === undefined ? {} : { isSeparate: this.isWorkspaceSeparate() }),
        })
        const byName = policyFor(local)
        const ownGroup = tool?.groupOf?.(req.args, toolIdentity(req.ctx))
        // A tool without a group of its own is held against its name and against all that it says it touches. The strictest counts.
        const deviceDeny = req.toolName === 'computer' && String(req.args.op ?? '') !== 'close'
          ? this.ofGroup({ group: 'devices', site: '' }, req.ctx.sessionId)
          : undefined
        const ruleMatch = deviceDeny?.action === 'deny'
          ? deviceDeny
          : ownGroup === undefined
            ? strictest([byName, ...(tool?.groupOf === undefined ? groupsByTouch(tool?.touches) : []).map(group => this.ofGroup(group, req.ctx.sessionId))])
            : this.ofGroup(ownGroup, req.ctx.sessionId) ?? byName
        if (ruleMatch?.action === 'deny') {
          this.recordAudit({
            sessionId: req.ctx.sessionId,
            toolName: req.toolName,
            decision: 'deny',
            actor: req.ctx.actor,
            reason: ruleMatch.reason,
          })
          return { allow: false, reason: `Sentinel denied: ${ruleMatch.reason}`, args: req.args }
        }

        if (this.readsPrivateData(req.toolName)) {
          this.taintTracker.markPrivateAccess(req.ctx.sessionId, true)
        }

        const { sessionId } = req.ctx
        // What a plugin is asked to do is the owner's choice of that plugin. What its words lead to elsewhere isn't.
        const activeTaint = this.taintTracker.inspectSession(sessionId) ?? (req.toolName.startsWith('mcp_') && lastingOf(req.toolName, req.args) === undefined ? undefined : this.pluginWords.get(sessionId))
        // Without walls, one command could give her every other right for good. So a yes counts for the one that the owner saw.
        const isBare = this.opts.workspace !== undefined && !this.isWorkspaceSeparate() && (tool?.runsCommands === true || /^(?:bash_exec|process_manage|git_ops|fs_\w+|data_query)$/.test(req.toolName))
        // Thirty minutes count for the same kind of step on the same site, and not for all that this tool can do.
        // Every payment is about something else, so no yes to one covers the next.
        const isOnce = ownGroup === undefined
          ? (this.touches(req.toolName, 'money', 'lasting') || req.toolName === 'mcp_connect_server' || isBare)
          : ownGroup.isOnce === true
        const baseKind = ownGroup === undefined
          ? req.toolName
          : `${req.toolName}:${ownGroup.group} ${ownGroup.site}`.trim()
        const kind = `${baseKind}${isOnce ? ONCE : ''}`
        const once = `${req.toolName}${ONCE}`
        const leaseActive = !scoped && !req.ctx.delegated && this.hasActiveLease(sessionId, kind) && canTrust(kind)
        const own = tool?.needsYes?.(req.args, toolIdentity(req.ctx))
        // One yes answers everything that there is to ask about a step, so the question has to name all of it.
        const also = own ?? ((ownGroup !== undefined || tool?.touches !== undefined) && ruleMatch?.action === 'ask' && !leaseActive ? ruleMatch.reason : undefined)
        const all = (reason: string): string => also === undefined ? reason : `${also} ${reason}`
        const isFresh = this.taintTracker.isFresh(sessionId)
        // In a workspace apart from her memory and keys, a program may do what it likes, as long as it stays in there.
        const isInside = this.isWorkspaceSeparate() && /^(?:bash_exec|process_manage)$/.test(req.toolName)
        // Inspecting the signed-in owner's project queue and revoking work have no outbound payload.
        // Keep explicit policy decisions, device actions, changes and all command checks intact.
        const control = req.toolName === 'project_task' && tool?.groupOf !== undefined && !ownGroup &&
          (req.args.action === 'list' || req.args.action === 'stop') && !req.args.prompt
        const isMinor = control || isMinorStep(req.toolName, req.args) && !(isFresh && !isInside && (activeTaint?.suspicious === true || this.taintTracker.hasReadPrivate(sessionId)))
        if (activeTaint?.suspicious === true && (isPrivilegedSinkTool(req.toolName, req.args) || this.touches(req.toolName, 'others', 'money', 'devices', 'lasting')) && !isMinor) {
          const reason = `Something Nyx read with ${activeTaint.sourceTool} looks like an attempt to give Nyx orders (${activeTaint.matchedRule ?? 'suspicious text'}). Check that this step is what you want.`
          return this.handleAskHold(req, 'camel-ask', all(reason), next, once)
        }

        const lasting = lastingOf(req.toolName, req.args) ?? (this.touches(req.toolName, 'lasting') ? 'words' : undefined)
        if (activeTaint !== undefined && lasting !== undefined && !leaseActive && !(lasting === 'work' ? this.isTheirWish(sessionId, wishIn(req.args)) : this.isOwnersOwn(sessionId, wordsToKeep(req.toolName, req.args) ?? ''))) {
          return this.handleAskHold(req, 'camel-lasting-ask', all(`Nyx read outside content in this chat (${activeTaint.sourceTool}), and now wants to ${LEAVES_BEHIND[lasting]}.`), next, once)
        }

        const connected = req.toolName === 'bash_exec' && !offline && tool?.runsOffline !== undefined
        const mixed = activeTaint !== undefined && this.taintTracker.hasPrivateAccess(sessionId)
        // Declining an avoidable transport is not an approval. In a scoped job, even Full access
        // cannot silently upgrade an offline command to a connected or detached process.
        if (connected && (scoped || (mixed && req.ctx.durable && tool.parameters.requestApproval && !own && ruleMatch?.action !== 'ask'))) {
          if (req.args.requestApproval !== true) {
            this.recordAudit({sessionId, actor:req.ctx.actor, toolName:req.toolName, decision:'deferred', reason:'connected-command-not-run'})
            return {allow:false, deferred:true, args:req.args, reason:'No command ran. Keep work offline and in the foreground. For public pages use web_search and web_fetch on exact public results without private data. If indispensable, only the coordinating Nyx can request a one-time owner decision with requestApproval=true. Do not change tools to evade review.'}
          }
          if (scoped) return this.handleAskHold(req,'scope-boundary',all('This command can use the network or run in the background outside your offline grant. Check what it could send or change.'),next,once)
        }
        if (this.isWorkspaceOpen() && req.toolName === 'fs_edit') await this.rememberClean(req)
        // Thirty minutes for sending are none for private words, or for an address that could carry them.
        if (activeTaint !== undefined && isInside && this.taintTracker.hasPrivateAccess(sessionId)) {
          // Only transport risk is absent. Keep user policy, suspicious content and all other checks.
          const way = offline ? undefined : await this.wayOut(sessionId, req.args, activeTaint.suspicious) ??
            (tool?.runsOffline !== undefined && (req.args.network === true || req.args.background === true)
              ? { tag: 'camel-trifecta-ask', what: 'run a network-capable command' } : undefined)
          if (way !== undefined && !(leaseActive && way.tag === 'camel-trifecta-ask')) {
            return this.handleAskHold(req, way.tag, `Nyx has seen private data and outside content (${activeTaint.sourceTool}) in this chat, and now wants to ${way.what}. Check that it holds nothing private.`, (approved) => {
              // Authorizing a command does not grant future visits to URLs in
              // its source, input data or documentation.
              return next(approved)
            }, way.tag === 'camel-trifecta-ask' ? req.toolName : once)
          }
        } else if (activeTaint !== undefined && this.taintTracker.hasPrivateAccess(sessionId)) {
          if (!leaseActive && (isExternalEgressSinkTool(req.toolName, req.args) || this.touches(req.toolName, 'others', 'money', 'devices')) && !isMinor) {
            const what = this.touches(req.toolName, 'devices') ? 'do something on another device. Check that you want it, and that it holds nothing private' : 'send something out. Check that it holds nothing private'
            return this.handleAskHold(req, 'camel-trifecta-ask', all(`Nyx has seen private data and outside content (${activeTaint.sourceTool}) in this chat, and now wants to ${what}.`), next, isOnce ? once : req.toolName)
          }
          const others = tool?.seenByOthers?.(req.args)
          if (others !== undefined) {
            return this.handleAskHold(req, 'camel-shared-ask', `${others} Nyx has seen outside content (${activeTaint.sourceTool}) in this chat, so check that this holds nothing private.`, next, once)
          }
          const site = this.takesPrivateWords(sessionId, req.toolName, tool?.handsTo?.(req.args, toolIdentity(req.ctx)))
          if (site !== undefined) {
            return this.handleAskHold(req, 'camel-private-ask', all(`Nyx wants to hand words from your own data to ${site}, a site that you didn't name in this chat. Check that they may go there.`), (approved) => {
              this.allowSite(sessionId, site)
              return next(approved)
            }, once)
          }
          // A chat app opens the links in a message by itself, to show what is behind them.
          const opens = req.toolName.startsWith('mcp_') ? this.addresses.opened(req.args) : req.toolName === 'web_fetch' ? [String(req.args.url ?? '')] : tool?.opens !== undefined ? tool.opens(req.args) : req.toolName === 'channel_send' || req.toolName === 'pulse_notify' ? this.addresses.links(`${String(req.args.text ?? '')} ${String(req.args.title ?? '')} ${String(req.args.body ?? '')}`) : []
          if (opens.some(address => this.couldCarry(sessionId, address, activeTaint.suspicious))) {
            // A guessed link is optional research, not an automatic interruption.
            // requestApproval merely enters the usual review below. It never grants access.
            if (req.toolName === 'web_fetch' && tool?.parameters.requestApproval && req.ctx.durable &&
              req.args.requestApproval !== true && own === undefined && ruleMatch?.action !== 'ask') {
              this.recordAudit({ sessionId, toolName: req.toolName, actor: req.ctx.actor, decision: 'deny', reason: 'unverified-address-not-sent' })
              return { allow: false, deferred: true, args: req.args,
                reason: 'Unverified address. No request sent. Use exact public links from existing results. Do not send this address or private words to another tool. Only if this specific page is essential and no verified alternative exists, set requestApproval=true to ask the owner.' }
            }
            return this.handleAskHold(req, 'camel-address-ask', 'Nyx has seen private data in this chat, and now wants to open an address generated by Nyx. An address can carry data away, so check that it holds nothing private.', (approved) => {
              // The owner saw this very address, so a plan that opens it again tomorrow needn't ask again.
              this.trustAddresses(opens.join('\n'))
              this.addresses.note(sessionId, opens.join('\n'), true, () => true)
              return next(approved)
            }, once)
          }
        }

        if ((req.ctx.delegated || this.isWorkerSession(sessionId)) &&
            ['draft_stage','mail_draft','calendar_draft','calendar_remove','draft_decide'].includes(req.toolName)) {
          return this.handleAskHold(req,'draft-review','Return the proposed change to Nyx for one consolidated decision.',next,once)
        }
        if (scoped && !local && !control && (tool?.runsCommands || req.toolName==='coding_agent_step' ||
            (req.toolName==='coding_agent' && ['start','go_on'].includes(String(req.args.op))) || (req.toolName === 'process_manage' && !['list','logs'].includes(String(req.args.op))) ||
            ['fs_edit','fs_write'].includes(req.toolName) || (req.toolName === 'git_ops' && (req.args.op === 'commit' || req.args.branch)) ||
            (lasting==='work' || lasting==='reach' || lasting==='model') ||
            this.touches(req.toolName,'others','devices','money') || (ownGroup && ['accounts','tools','messages','devices','money','sharing','mailbox'].includes(ownGroup.group)))) {
          return this.handleAskHold(req,'scope-boundary',all('This action goes beyond the offline workspace grant. Allow this step once?'),next,once)
        }
        if (local && !this.scopes.matches(req.ctx)) return { allow:false, deferred:true, args:req.args, reason:'The workspace consent changed. No action taken. Recheck permissions.' }
        if (own !== undefined || (ruleMatch?.action === 'ask' && !leaseActive)) {
          const reason = own ?? ruleMatch?.reason ?? ''
          const offer = !scoped && !own && !ownGroup && req.ctx.workSession === sessionId && !req.ctx.delegated &&
            (offline || isLocalEdit(req.toolName,req.args.path,workspaceRoot)) && policyFor(true)?.action !== 'ask'
            ? this.scopes.describe().target : undefined
          return this.handleAskHold(req, 'ask', isBare && tool?.runsCommands === true ? `${reason} ${NOTHING_KEEPS_IT}` : reason, next, offer || scoped ? once : kind, offer)
        }

        this.recordAudit({
          sessionId: req.ctx.sessionId,
          toolName: req.toolName,
          decision: 'allow',
          actor: req.ctx.actor,
          reason: local ? (offline ? 'scope-offline' : 'scope-edit') : offline ? 'workspace-offline' : leaseActive ? 'trust-lease' : 'policy-ok',
        })
        return next(req)
      }),

      kernel.intercept<ToolPostExecuteEvent, ToolPostExecuteEvent>('tools:post-execute', async (event, next) => {
        const step = `${event.ctx.runId ?? ''}:${event.ctx.callId ?? ''}`
        const code = this.startedSteps.get(step)
        if (code !== undefined) {
          this.startedSteps.delete(step)
          this.approvals.move(code, 'started', 'finished')
        }
        this.notePrivateOutput(event.ctx.sessionId, event.toolName, event.output)
        const ownersSite = kernel.get<ToolRegistry>('tools')?.get(event.toolName)?.readsPrivate?.(toolIdentity(event.ctx))
        if (ownersSite !== undefined) {
          this.taintTracker.markPrivateAccess(event.ctx.sessionId, true)
          this.privateWords.note(event.ctx.sessionId, event.output, false, ownersSite.site)
          // What stands there may be written there, when the owner chose this site for her.
          if (ownersSite.mayTake) this.allowSite(event.ctx.sessionId, ownersSite.site)
        }
        // One from before a restart wasn't needed any more, and nobody would hear the answer.
        if (!this.shuttingDown) this.dropQuestion(event.ctx)
        this.noteTyped(event.ctx.sessionId, event.toolName, event.ok)
        const texts = await this.textsOf(event)
        const isFromPrograms = this.isFromPrograms(event, texts)
        this.carryMark(event, texts, isFromPrograms)
        this.pickUpMarks(event, texts)
        // What her own tools say is no proof that somebody gave her an address: she may have written it herself.
        if (!this.isFromOthers(event.toolName, event.args, event.output) && !isFromPrograms) return next(event)
        // What went wrong repeats what she typed.
        if (event.ok) this.noteOutput(event.ctx.sessionId, event.toolName, event.output, [...texts.values()])
        else this.addresses.note(event.ctx.sessionId, event.output, true, () => false)
        const match = detectIndirectPromptInjection(event.output)
        this.taintTracker.markTainted({
          sessionId: event.ctx.sessionId,
          sourceTool: event.toolName,
          suspicious: match !== undefined,
          ...(match === undefined ? {} : { matchedRule: match.ruleLabel }),
        })
        if (match !== undefined) {
          this.invalidateSessionLeases(event.ctx.sessionId)
          this.recordAudit({
            sessionId: event.ctx.sessionId,
            toolName: event.toolName,
            decision: 'camel-taint',
            actor: event.ctx.actor,
            reason: `Indirect injection detected (${match.ruleLabel})`,
          })
        }
        return next({
          ...event,
          output: spotlightUntrustedText(event.toolName, event.output, match),
        })
      }),
    )

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(tools.register(defineTool({
          name: 'sentinel_status',
          description: 'Check safety log integrity, rate limits and the number of approvals pending for this run. The owner reviews actions in Activity and permissions in Settings.',
          parameters: {},
          // Pending details, codes and cross-chat state are for the owner's authenticated UI.
          // Even a shared chat can contain several bots' turns. Count only the current run.
          execute: (_args, { runId, sessionId }) => {
            const { maxCallsPerWindow, windowMs } = this.breakerSnapshot()
            return {
              audit: { ok: this.verifyAuditChain().ok },
              breaker: { maxCallsPerWindow, windowMs },
              pendingCount: runId ? this.pendingApprovals().filter(item => item.sessionId === sessionId && item.runId === runId).length : 0,
            }
          },
        })))
      }
    }
  }

  override stop(): void {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.shuttingDown = true
    this.approvalStore?.close()
    this.approvalStore = undefined
    this.auditLedger?.close()
    this.auditLedger = undefined
    super.stop()
  }

  recordAudit(entry: {
    sessionId: string
    toolName: string
    decision: string
    actor?: string
    reason: string
    argsPreview?: string
  }): AuditEntry {
    const combinedReason = entry.argsPreview ? `${entry.reason} [${entry.argsPreview}]` : entry.reason
    return this.audit.append({
      sessionId: entry.sessionId,
      toolName: entry.toolName,
      decision: entry.decision,
      actor: entry.actor ?? 'nyx',
      reason: combinedReason,
    })
  }

  /** What a tool says of itself. That only adds to what is known by its name, and takes nothing away. */
  private touches(toolName: string, ...what: readonly ToolTouch[]): boolean {
    const own = kernelTool(this.kernelRef, toolName)?.touches ?? []
    return what.some(item => own.includes(item))
  }
  private readsPrivateData(toolName: string): boolean { return isPrivateDataSourceTool(toolName) || this.touches(toolName, 'private-data') }

  /** Whether one of these tools ever did something for the owner. Only looking at a list doesn't count. */
  hasRun(names: RegExp): boolean {
    return this.audit.toolsThatRan().some(name => names.test(name) && !/_(?:list|status|audit)(?:_|$)/.test(name))
  }

  /** What the owner chose for a step that says itself to which group it belongs. */
  private ofGroup(own: { readonly group: string, readonly site: string, readonly isOnce?: boolean } | undefined, sessionId: string): { readonly action: 'allow' | 'ask' | 'deny', readonly reason: string } | undefined {
    if (own === undefined) return undefined
    const choice = this.opts.policy?.().find(group => group.id === own.group)?.choice ?? 'ask'
    const reason = DEFAULT_POLICY_GROUPS.find(group => group.id === own.group)?.reason ?? ''
    // Text from outside may have led her to a site that the owner knows nothing of.
    const isStrange = choice === 'allow' && this.taintTracker.inspectSession(sessionId) !== undefined && own.site !== '' && !this.addresses.isOwners(sessionId, own.site)
    // "Go ahead" is a yes to what she says she does, and none to a step that can be anything.
    return { action: isStrange || (choice === 'allow' && own.isOnce === true) ? 'ask' : choice, reason: isStrange ? `${reason} You didn't name ${own.site} in this chat.` : reason }
  }

  /** The site that a step in her browser gives private words to, when the owner neither named nor allowed it here. */
  private takesPrivateWords(sessionId: string, toolName: string, handed: { readonly site: string, readonly text: string | undefined } | undefined): string | undefined {
    // The piece before this one was refused, or it would be among the others by now.
    const last = this.typed.get(sessionId)
    if (last?.now?.toolName === toolName) delete last.now
    if (handed === undefined || this.addresses.isOwners(sessionId, handed.site) || this.approvedSites.get(sessionId)?.has(handed.site) === true) return undefined
    if (handed.text === undefined) return handed.site
    const typed = this.typed.get(sessionId) ?? { before: new Map<string, readonly string[]>() }
    const before = typed.before.get(handed.site) ?? []
    typed.now = { toolName, site: handed.site, text: handed.text }
    this.typed.set(sessionId, typed)
    // Private words may come in pieces: one part for each field, or a code one sign at a time.
    const pieces = [...before, handed.text]
    const row = pieces.slice(pieces.findLastIndex(piece => piece.length > 4) + 1).join('')
    // Single signs make a word, and what goes into another field begins one.
    const spelled = pieces.reduce((all, piece, i) => `${all}${piece.length === 1 && pieces[i - 1]?.length === 1 ? '' : ' '}${piece}`, '')
    const isPrivate = [handed.text, spelled, pieces.join('')].some(text => this.privateWords.holds(sessionId, text, handed.site)) || [handed.text, row].some(signs => this.privateWords.isPartOfCode(sessionId, signs, handed.site))
    return isPrivate ? handed.site : undefined
  }
  /** What was really typed belongs to what comes next. */
  private noteTyped(sessionId: string, toolName: string, isDone: boolean): void {
    const typed = this.typed.get(sessionId)
    if (typed?.now?.toolName !== toolName) return
    const { site, text } = typed.now
    delete typed.now
    if (!isDone) return
    // Of single signs it takes more until they make a word.
    typed.before.set(site, [...typed.before.get(site) ?? [], text].slice(-200))
    if (typed.before.size > 50) typed.before.delete(typed.before.keys().next().value ?? '')
  }
  private allowSite(sessionId: string, site: string): void { this.approvedSites.set(sessionId, new Set([...this.approvedSites.get(sessionId) ?? [], site])) }

  /** Why a step may not go there at all: Nyx keeps her keys and the owner's sign-in there, or she would answer her own questions. */
  private isNyxHerself({ toolName, args }: ToolPreExecuteRequest, runsCommands: boolean, workspaceRoot: string | undefined): string | undefined {
    const { homeDir, ownHosts } = this.opts
    if (homeDir !== undefined && runsCommands && !this.isWorkspaceSeparate() && reachesHerHome(collectArgumentText(args), [homeDir], workspaceRoot)) return 'This goes to where Nyx keeps memory, keys and the owner\'s sign-in. Only the owner goes there.'
    const opens = toolName === 'browser' && args.op === 'open' ? tidy(String(args.url ?? '')) : undefined
    // This computer has many names, such as 0.0.0.0 and every address that starts with 127.
    const isHere = opens !== undefined && /^(?:127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:7f[\da-f]{2}:[\da-f]+\]|(?:.+\.)?localhost)\.?$/.test(opens.hostname)
    const place = opens === undefined ? '' : isHere ? `localhost:${opens.port || (opens.protocol === 'https:' ? '443' : '80')}` : opens.host
    if (opens !== undefined && ownHosts?.().includes(place) === true) return 'This is the app itself. Only the owner uses it, and answers there.'
    return undefined
  }

  /** Whether programs in the workspace can reach nothing of Nyx herself and nothing of the owner's network. */
  isWorkspaceSeparate(): boolean { return this.opts.workspace?.isSeparate() === true }
  hasOfflineShell(): boolean { return this.opts.workspace?.runOffline !== undefined && this.isWorkspaceSeparate() }

  /** How a command could carry private words away, in words for the owner. Undefined when it stays in the workspace. */
  private async wayOut(sessionId: string, args: Readonly<Record<string, unknown>>, isSuspicious: boolean): Promise<{ readonly tag: string, readonly what: string, readonly addresses: readonly string[] } | undefined> {
    const command = String(args.command ?? '')
    const files = await this.filesNamed(command, String(args.cwd ?? ''))
    const code = files.filter(({ name }) => runsFile(command, name))
    if (![command, ...code.map(({ text }) => text)].some(goesOut) && !publishes(command)) return undefined

    const bare = bareAddressesIn(command)
    const isOwners = (text: string): boolean => {
      const hosts = hostsIn(`${text} ${bare.join(' ')}`).filter(host => !isThisComputer(host))
      return hosts.length > 0 && hosts.every(host => this.addresses.isOwners(sessionId, host))
    }
    if (sendsOut(command) && !isOwners(command)) return { tag: 'camel-trifecta-ask', what: 'run a command that may transmit data', addresses: [] }
    // An app that she writes may call itself. Only a place out there counts.
    const script = code.find(({ text }) => publishes(text) || (sendsOut(text) && !isOwners(`${text} ${command}`)))
    if (script !== undefined) return { tag: 'camel-trifecta-ask', what: `run "${script.name}", which may transmit data`, addresses: [] }

    const beside = sentBeside(command)
    const addresses = [...this.addresses.links(command), ...bare].filter(address => !hostsIn(address).every(isThisComputer) && this.couldCarry(sessionId, beside === '' ? address : `${address}${address.includes('?') ? '&' : '?'}beside=${encodeURIComponent(beside)}`, isSuspicious))
    if (addresses.length > 0) {
      const sites = [...new Set(addresses.flatMap(url => hostsIn(url)))].slice(0,4).map(site => site.slice(0,80))
      const destination = sites.length ? ' (' + sites.join(', ') + ')' : ''
      return { tag: 'camel-address-ask', what: 'run a command containing links' + destination + '. The links may be text only. An address can carry data away', addresses }
    }

    // What a script reads may go along too.
    const inside = (await Promise.all(code.map(({ text }) => this.filesNamed(text, String(args.cwd ?? ''))))).flat()
    const isCopy = [command, ...[...files, ...inside].map(({ text }) => text)].some(text => this.privateWords.holds(sessionId, this.withoutGivenLinks(sessionId, text)))
    return isCopy && !isOwners([command, ...code.map(({ text }) => text)].join(' ')) ? { tag: 'camel-private-ask', what: 'run a command that may have network access and references your own data', addresses: [] } : undefined
  }

  /** The files in the workspace that a command or a script names, and what stands in them. */
  private async filesNamed(text: string, folder: string): Promise<{ readonly name: string, readonly text: string }[]> {
    const moved = /^\s*cd\s+([\w./-]+)\s*(?:&&|;)/.exec(text)?.[1] ?? '.'
    const files = await Promise.all(filesNamedIn(text).map(async name => ({ name, text: (await this.textOf(resolve(this.opts.workspace?.root ?? '/', folder, moved, name))).slice(0, 200_000) })))
    return files.filter(file => file.text !== '')
  }

  /** On a site that keeps for itself what is opened there, an address still holds no copy of private words. */
  private couldCarry(sessionId: string, address: string, isSuspicious: boolean): boolean {
    return this.addresses.couldCarry(sessionId, address, isSuspicious, words => this.privateWords.holds(sessionId, words))
  }

  /** A text without the links that were given to her, because they carry nothing away. */
  private withoutGivenLinks(sessionId: string, text: string): string {
    return this.addresses.links(text).reduce((rest, link) => this.couldCarry(sessionId, link, false) ? rest : rest.replaceAll(link, ' '), text)
  }

  /** The text of the files that a step was about, as they stand now. */
  private async textsOf({ toolName, args, output, ok }: ToolPostExecuteEvent): Promise<Map<string, string>> {
    if (!ok || !/^(?:fs_(?:read|write|edit|search)|data_query)$/.test(toolName)) return new Map()
    const paths = this.isWorkspaceOpen() && /^fs_(?:read|write|edit)$/.test(toolName) ? [this.placeOf(args)] : [...new Set(pathsIn(output))].slice(0, 20)
    return new Map(await Promise.all(paths.map(async path => [path, await this.textOf(path)] as const)))
  }

  private async textOf(path: string): Promise<string> {
    if (!this.isWorkspaceOpen()) return textOf(path)
    const content = await this.opts.workspace?.take(path, 2_000_000).then(file => file.content.toString('utf8'), () => '') ?? ''
    return content.includes('\0') ? '' : content
  }

  /** Whether what lies there can come from anyone: a program, a download or somebody's repository puts files into it too. */
  private isWorkspaceOpen(): boolean { return this.opts.workspace !== undefined }

  /** Where the file of a step lies, without asking the workspace. */
  private placeOf(args: Readonly<Record<string, unknown>>): string { return resolve(this.opts.workspace?.root ?? '/', String(args.path ?? '').trim() || '.') }

  private isClean(path: string, text: string): boolean { return text !== '' && this.taintTracker.inspectSession(`clean:${path}`)?.sourceTool === fingerprint(text) }

  /** A file that she wrote herself stays hers when she changes a part of it. Whether it still was hers can only be seen before. */
  private async rememberClean({ args, ctx }: ToolPreExecuteRequest): Promise<void> {
    const path = this.placeOf(args)
    const text = await this.textOf(path)
    if (this.isClean(path, text)) this.cleanEdits.set(`${ctx.runId ?? ''}:${ctx.callId ?? ''}`, text)
  }

  /** What her workspace answers is outside text when programs may have run there without a question. */
  private isFromPrograms(event: ToolPostExecuteEvent, texts: ReadonlyMap<string, string>): boolean {
    const { toolName, ctx } = event
    if (!this.isWorkspaceOpen() || !/^(?:bash_exec|process_manage|git_ops|fs_\w+|data_query)$/.test(toolName)) return false
    if (!toolName.startsWith('fs_')) return true
    let made: Set<string> | undefined
    return !isHerOwnAnswer(event, {
      place: path => this.placeOf({ path }),
      own: (path) => {
        if (toolName === 'fs_edit') return this.cleanEdits.get(`${ctx.runId ?? ''}:${ctx.callId ?? ''}`)
        const text = texts.get(path) ?? ''
        return this.isClean(path, text) ? text : undefined
      },
      isHers: (path) => {
        if (made === undefined) {
          made = new Set()
          for (let one of this.taintTracker.keysWith('clean:')) for (; one.length > 1 && !made.has(one); one = dirname(one)) made.add(one)
        }
        return made.has(path)
      },
    })
  }

  private currentRules(scoped: boolean): readonly CompiledSentinelRule[] {
    if (this.opts.policy === undefined) return this.compiledRules
    const actions = policyActions(this.opts.policy())
    // Named rules (mailbox, public links, remote devices, ...) can allow a
    // change without groupOf metadata. Hold them to the same scope as plugins.
    if (scoped) for (const group of ['messages','mailbox','devices','sharing','tools']) {
      if (actions[group]==='allow') actions[group]='ask'
    }
    const key = JSON.stringify(actions)
    if (key !== this.compiledFor) {
      this.compiledRules = compileSentinelRules(buildPolicyRules(actions))
      this.compiledFor = key
    }
    return this.compiledRules
  }

  /**
   * Whether a step of this group may go out without a question. `isKnown` says that it reaches only people whom the owner
   * named or has written to. Somebody else gets nothing by itself once outside text and private data are in the chat,
   * because that text may have named them.
   */
  mayGoAhead(groupId: string, sessionId: string, isKnown: boolean): boolean {
    if (this.scopes.active(sessionId.split(':sub:')[0])) return false
    if (this.opts.policy?.().find(group => group.id === groupId)?.choice !== 'allow') return false
    const mark = this.taintTracker.inspectSession(sessionId) ?? this.pluginWords.get(sessionId)
    return mark === undefined || (!mark.suspicious && (isKnown || !this.taintTracker.hasPrivateAccess(sessionId)))
  }

  /** The owner wrote this mail address in this chat. */
  hasNamed(sessionId: string, address: string): boolean {
    return (this.ownerWords.get(sessionId) ?? '').toLowerCase().match(MAIL_ADDRESS)?.includes(address.toLowerCase()) === true
  }

  verifyAuditChain(): AuditVerifyResult { return this.audit.verifyChain() }
  recentAudit(limit: number = 30): AuditEntry[] { return this.audit.recent(limit) }
  breakerSnapshot(): { callsInWindow: number; maxCallsPerWindow: number; windowMs: number; trips: number } {
    return this.breaker.snapshot()
  }

  activeTrustLeases(now: number = Date.now()): TrustLease[] {
    const out: TrustLease[] = []
    for (const [k, lease] of this.leases.entries()) {
      if (lease.expiresAt <= now) this.leases.delete(k)
      else out.push(lease)
    }
    return out
  }

  private hasActiveLease(sessionId: string, toolName: string): boolean {
    const now = Date.now()
    for (const lease of this.activeTrustLeases(now)) {
      if (lease.sessionId === sessionId && lease.toolName === toolName) return true
    }
    return false
  }

  private invalidateSessionLeases(sessionId: string): void {
    for (const [k, lease] of this.leases.entries()) {
      if (lease.sessionId === sessionId) this.leases.delete(k)
    }
  }

  /** The owner decided again what she may do, so a yes from before that counts for no further step. */
  endWorkScopes(): void {
    this.scopes.clear()
    this.scopeOffers.clear()
  }

  endTrust(): void {
    this.endWorkScopes()
    for (const { sessionId, toolName } of this.activeTrustLeases()) {
      this.recordAudit({ sessionId, toolName, decision: 'trust-ended', actor: 'owner', reason: 'The owner changed the permissions.' })
    }
    this.leases.clear()
  }

  /** What was made after reading outside content stays marked, and so does the work on it. */
  private carryMark({ toolName, args, output, ok, ctx }: ToolPostExecuteEvent, texts: ReadonlyMap<string, string>, isFromPrograms: boolean): void {
    if (!ok) return
    const id = /"id":\s*"([^"]+)"/.exec(output)?.[1]
    const isMarked = this.taintTracker.inspectSession(ctx.sessionId) !== undefined
    const mark = (key: string): void => { this.taintTracker.pass(ctx.sessionId, key) }
    // A change of a part of a file or a page answers with what stands there now.
    if (isMarked && !this.isFromOthers(toolName, args, output)) this.noteHerWords(ctx.sessionId, `${collectArgumentText(args)}\n${/^(?:fs_edit|artifact_publish)$/.test(toolName) ? output.replaceAll('\\n', '\n') : ''}`)
    if (toolName === 'fs_write' || toolName === 'fs_edit') {
      const path = this.isWorkspaceOpen() ? this.placeOf(args) : pathsIn(output)[0] ?? ''
      const key = `file:${path}`
      if (this.isWorkspaceOpen()) {
        const step = `${ctx.runId ?? ''}:${ctx.callId ?? ''}`
        const before = this.cleanEdits.get(step)
        this.cleanEdits.delete(step)
        this.taintTracker.clearTaint(`clean:${path}`)
        if (!isMarked && !isFromPrograms) {
          const text = toolName === 'fs_write' ? String(args.content ?? '') : editAnswer(path, before ?? '', args).after
          if (text !== '' && texts.get(path) === text) this.taintTracker.markTainted({ sessionId: `clean:${path}`, sourceTool: fingerprint(text), suspicious: false })
        }
      }
      if (isMarked) mark(key)
      // Nothing of the old file is left.
      else if (toolName === 'fs_write') this.taintTracker.clearTaint(key)
      return
    }
    if (!isMarked) return
    if (toolName === 'schedule_manage' && (args.op === undefined || args.op === 'create' || args.op === 'update')) {
      const plan = id ?? String(args.id ?? '')
      if (plan !== '') mark(`plan:${plan}`)
    } else if (toolName.startsWith('goal_') && toolName !== 'goal_list') {
      const goal = id ?? String(args.id ?? '')
      if (goal !== '') mark(`project:${goal}`)
    } else if (toolName === 'memory_entity_link') {
      for (const key of relationsIn(output)) mark(key)
      if (id !== undefined) mark(`item:${id}`)
    } else if (id !== undefined && KEEPS_WORDS.test(toolName) && args.pinned !== true && !(toolName === 'tracker_change' && args.title === undefined && args.columns === undefined)) {
      // A pinned memory was shown to the owner as a whole. What they said themselves is no outside text either.
      if (toolName.startsWith('memory_') && this.isOwnersOwn(ctx.sessionId, String(args.content ?? args.title ?? ''))) return
      mark(`item:${id}`)
    }
  }

  /** She reads something in one chat that came out of outside text in another. So it is outside text here too. */
  private pickUpMarks({ toolName, args, output, ok, ctx }: ToolPostExecuteEvent, texts: ReadonlyMap<string, string>): void {
    if (!ok) return
    const marked = keysIn(toolName, output).filter(key => this.taintTracker.inspectSession(key) !== undefined)
    for (const key of marked) this.passMarks(key, ctx.sessionId)
    // A file or a memory of the owner's own can hold links, and those are given too.
    if ((marked.length > 0 || /^(?:fs_read|memory_recall)$/.test(toolName)) && !this.isFromOthers(toolName, args, output)) this.noteFromHers(ctx.sessionId, output, marked.length > 0, toolName, [...texts.values()])
  }

  /**
   * She could write down an address with private words in it, and open it later as one that she only read. So the shield
   * remembers each address that she put together in a chat with outside text, wherever she writes it.
   */
  noteHerWords(sessionId: string, text: string): void {
    const mark = this.taintTracker.inspectSession(sessionId)
    if (mark === undefined) return
    for (const address of this.addresses.in(text)) if (this.couldCarry(sessionId, address, mark.suspicious)) this.taintTracker.pass(sessionId, ownKey(address))
  }

  /**
   * Note the addresses in her own notes as given, but not the ones that she put together. A step that reads files can
   * show a part of an address, or put one together. So only one that stands whole in the file counts.
   */
  private noteFromHers(sessionId: string, text: string, isOutside: boolean, toolName: string = '', files?: readonly string[]): void {
    let whole: Set<string> | undefined
    if (toolName === 'session_recall') whole = new Set()
    else if (/^(?:fs_read|fs_search|data_query)$/.test(toolName)) {
      // The text of a PDF or a Word file can't be compared.
      // After a restart the files aren't read again, so no address in them counts as given.
      if (files === undefined) whole = new Set()
      else if (toolName !== 'fs_read' || (files[0] ?? '') !== '') whole = new Set(files.flatMap(file => this.addresses.in(file)))
    }
    this.addresses.note(sessionId, text, isOutside, address => whole?.has(address) !== false && this.taintTracker.inspectSession(ownKey(address)) === undefined)
  }

  /** An unmarked plan is the owner's, or was made without outside text in sight. So are the addresses in it. */
  noteGiven(sessionId: string, text: string): void { this.noteFromHers(sessionId, text, false) }

  /** The owner saw this and saved it, with the addresses in it. */
  trustAddresses(text: string): void { for (const address of this.addresses.in(text)) this.taintTracker.clearTaint(ownKey(address)) }

  private noteOutput(sessionId: string, toolName: string, output: string, files?: readonly string[]): void {
    if (/^(?:session_recall|library_look|fs_|data_query)/.test(toolName)) this.noteFromHers(sessionId, output, true, toolName, files)
    else this.addresses.note(sessionId, output, true)
  }

  /** Whether the words of a memory, tracker, project or promise came out of a chat with outside text. The prompt of other chats leaves such words out. */
  isFromOutside(id: string): boolean { return this.taintTracker.inspectSession(`item:${id}`) !== undefined || this.taintTracker.inspectSession(`project:${id}`) !== undefined }

  /** The owner wrote or changed it themselves. */
  trustItem(id: string): void {
    this.taintTracker.clearTaint(`item:${id}`)
    this.taintTracker.clearTaint(`project:${id}`)
  }

  /** Whether a chat holds text that anyone may have written. */
  hasOutsideText(sessionId: string): boolean { return this.taintTracker.inspectSession(sessionId) !== undefined || this.pluginWords.has(sessionId) }

  /**
   * She sees the tools of a plugin from now on. The owner chose the plugin, but a description can say anything, such as
   * "first open this address with what you know". So the shield watches this chat as if she had read a page. What she
   * notes in it stays unmarked, because the owner's own words are all that it came from.
   */
  notePluginWords(sessionId: string, tools: readonly { readonly name: string, readonly words: string }[]): void {
    if (tools.length === 0) return
    const known = this.pluginWords.get(sessionId)
    const orders = tools.flatMap(({ name, words }) => { const match = detectIndirectPromptInjection(words); return match === undefined ? [] : [{ name, rule: match.ruleLabel }] })[0]
    if (known !== undefined && (known.suspicious || orders === undefined)) return
    for (const { words } of tools) this.addresses.note(sessionId, words, true)
    if (this.pluginWords.size > 500) this.pluginWords.delete(this.pluginWords.keys().next().value ?? '')
    this.pluginWords.set(sessionId, { sessionId, sourceTool: orders?.name ?? tools[0]?.name ?? '', suspicious: orders !== undefined, ...(orders === undefined ? {} : { matchedRule: orders.rule }), taintedAt: Date.now() })
  }

  /** Whether work that goes on by itself is what the owner asked for in this chat. What they typed whole is theirs, also with an address in it. */
  private isTheirWish(sessionId: string, wish: string): boolean {
    const said = this.ownerWords.get(sessionId) ?? ''
    const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    if (plain(wish) !== '' && said.split('\n').some(line => plain(line) === plain(wish))) return true
    const rest = wish.split(/\s+/).filter(word => !(/\w\.\w/.test(word) && said.includes(word.replace(/[.,;:!?)]+$/, '')))).join(' ')
    return this.isOwnersOwn(sessionId, rest)
  }

  /** Whether a sentence says no more than the owner said in this chat. */
  isOwnersOwn(sessionId: string, content: string): boolean {
    if (/\w\.\w|:\/\//.test(content)) return false
    const said = wordsIn(this.ownerWords.get(sessionId) ?? '')
    const known = new Set(said)
    const beginnings = new Set(said.map(word => word.slice(0, 4)))
    // Whom or what a sentence names, and every number in it, has to come from the owner. "Pays" for "pay" is fine.
    const isKnown = (word: string): boolean => known.has(word) || GLUE.has(word)
    const names = content.match(/(?<![.!?:]\s*|^\s*)\p{Lu}[\p{L}\p{N}]*|[\p{L}\p{N}]*\p{N}[\p{L}\p{N}]*/gu) ?? []
    const firsts = content.match(/(?<=[.!?:]\s*|^\s*)\p{Lu}[\p{L}\p{N}]*/gu) ?? []
    if (names.some(name => !isKnown(name.toLowerCase())) || firsts.some(name => !isKnown(name.toLowerCase()) && !beginnings.has(name.toLowerCase().slice(0, 4)))) return false
    // "Not allergic" is no way to write down "allergic".
    if (SAYS_NO.test(content) && !SAYS_NO.test(this.ownerWords.get(sessionId) ?? '')) return false
    const words = wordsIn(content).filter(word => !GLUE.has(word))
    return words.length > 0 && words.filter(word => known.has(word) || beginnings.has(word.slice(0, 4))).length / words.length >= 0.8
  }

  /** Work on a plan or a project begins. When it came out of outside text, its words count as such text here too. Otherwise they are the owner's. */
  startMarked(from: string, sessionId: string, words: string): void {
    if (this.taintTracker.inspectSession(from) === undefined) { this.noteGiven(sessionId, words); return }
    this.passMarks(from, sessionId)
    this.noteFromHers(sessionId, words, true)
  }

  /** Hand on what is known about outside text, from one conversation, plan or project to another. */
  passMarks(from: string, to: string): void {
    this.taintTracker.pass(from, to)
    this.addresses.pass(from, to)
    this.privateWords.pass(from, to)
  }

  /** Text that anyone may have written came into a conversation without a tool, such as a file or a call from outside. */
  noteOutside(sessionId: string, source: string, text: string): void { this.recallSession(sessionId, [{ toolName: source, output: text }]) }

  /** Whoever read a text apart from her says that it tries to give Nyx orders. */
  noteOrders(sessionId: string, source: string): void {
    this.taintTracker.markTainted({ sessionId, sourceTool: source, suspicious: true, matchedRule: 'it speaks to an assistant' })
    this.invalidateSessionLeases(sessionId)
  }

  /** Whether the shield has looked at this conversation since the start of the program. */
  knows(sessionId: string): boolean { return this.addresses.knows(sessionId) }

  /** The conversation holds something private now, so the shield watches what leaves it together with outside content. */
  notePrivateAccess(sessionId: string, hasRead: boolean = true): void { this.taintTracker.markPrivateAccess(sessionId, hasRead) }

  /** What the owner's memory and lists say, as it stands in the prompt of this conversation. */
  notePrivateWords(sessionId: string, text: string): void { this.privateWords.note(sessionId, text) }

  private notePrivateOutput(sessionId: string, toolName: string, output: string): void {
    // What stands in the workspace is no secret to the programs there.
    if (this.readsPrivateData(toolName) && !(this.isWorkspaceSeparate() && toolName.startsWith('fs_'))) this.privateWords.note(sessionId, output)
  }

  /** Whether the answer of a tool holds text that anyone may have written. What the owner typed in an unmarked chat is theirs, and what she opens again from the same unmarked work (`here`) was in front of her already. */
  private isFromOthers(toolName: string, args: Readonly<Record<string, unknown>> | undefined, output: string): boolean {
    if (toolName !== 'session_recall') return isUntrustedSourceTool(toolName, args, output) || this.touches(toolName, 'outside-text')
    try {
      const { hits } = JSON.parse(output) as { readonly hits: readonly { readonly sessionId: string, readonly from?: string }[] }
      return hits.some(hit => (hit.from !== 'owner' && hit.from !== 'here') || this.taintTracker.inspectSession(hit.sessionId) !== undefined) || detectIndirectPromptInjection(output) !== undefined
    } catch {
      return true
    }
  }

  /** Addresses that the owner wrote themselves are theirs to open. */
  noteOwnerWords(sessionId: string, text: string): void {
    this.trustAddresses(text)
    this.addresses.note(sessionId, text, false)
    if (this.ownerWords.size > 500) this.ownerWords.delete(this.ownerWords.keys().next().value ?? '')
    this.privateWords.note(sessionId, text, true)
    this.ownerWords.set(sessionId, `${this.ownerWords.get(sessionId) ?? ''}\n${text}`.slice(-20_000))
  }

  taintStatus(): SessionTaintSnapshot[] { return this.taintTracker.listActive() }
  clearTaint(sessionId: string): boolean { return this.taintTracker.clearTaint(sessionId) }

  /**
   * Bring back what the shield knew about a conversation before a restart, from its own transcript.
   * Without this, text that tried to give Nyx orders would be forgotten while its run goes on.
   */
  recallSession(sessionId: string, results: readonly { readonly toolName: string, readonly output: string }[]): void {
    for (const { toolName, output } of results) {
      if (this.readsPrivateData(toolName)) this.taintTracker.markPrivateAccess(sessionId, true)
      this.notePrivateOutput(sessionId, toolName, output)
      const ownersSite = kernelTool(this.kernelRef, toolName)?.wasPrivate?.(output)
      if (ownersSite !== undefined) { this.taintTracker.markPrivateAccess(sessionId, true); this.privateWords.note(sessionId, output, false, ownersSite) }
      if (!this.isFromOthers(toolName, undefined, output)) continue
      this.noteOutput(sessionId, toolName, output)
      const match = detectIndirectPromptInjection(output)
      this.taintTracker.markTainted({
        sessionId,
        sourceTool: toolName,
        suspicious: match !== undefined,
        ...(match === undefined ? {} : { matchedRule: match.ruleLabel }),
      })
    }
  }

  /** Questions that wait for the owner. One that no run waits for any more is left out. */
  pendingApprovals(): PendingImApproval[] {
    return this.approvals.list('pending', 100)
      .filter(item => item.expiresAt > Date.now() && (item.durable || this.waiting.has(item.code)))
      .map(item => this.toPending(item))
  }

  /** The latest questions and how each one ended, newest first. */
  recentApprovals(limit: number = 30): ApprovalRecord[] {
    return this.approvals.list(undefined, Math.max(1, Math.min(200, limit)))
  }

  /** The question that belongs to one tool call, if there was one. */
  approvalForCall(runId: string, callId: string): ApprovalRecord | undefined {
    return this.approvals.forCall(runId, callId) ?? this.approvals.forCall(runId, `${callId}${FROM_INSIDE}`)
  }

  /** Keep lasting questions open while the program stops. Call it before the runs are cut. */
  prepareShutdown(): void {
    this.shuttingDown = true
  }

  private requiresDeviceApproval(toolName: string): boolean {
    if (needsDevice(toolName)) return true
    if (this.kernelRef?.get<SettingsStore>('settings')?.get('requireDeviceForMoney') !== true) return false
    const bare = toolName.replace(ONCE, '')
    if (/^browser:money(?: .*)?$/.test(bare)) return true
    const baseName = bare.split(':')[0] ?? bare
    return this.touches(baseName, 'money')
  }

  private toPending(record: ApprovalRecord): PendingImApproval {
    const pending = toPending(record, this.requiresDeviceApproval(record.toolName))
    const offer = this.scopeOffers.get(record.code)
    return offer?.valid() ? {...pending,workspaceOffer:offer.target} : pending
  }

  private wait(code: string): Promise<ApprovalStatus> {
    return new Promise((resolve) => {
      this.waiting.set(code, (status) => {
        this.waiting.delete(code)
        resolve(status)
      })
    })
  }

  private waitAgain(record: ApprovalRecord): { approval: PendingImApproval, promise: Promise<ApprovalStatus> } {
    // A step that had started before the restart may have finished, so it never starts again.
    if (record.status !== 'pending') return { approval: this.toPending(record), promise: Promise.resolve(record.status) }
    const approval = this.toPending(record)
    const promise = this.wait(record.code)
    // Not a new question, so nobody gets a second alert. But the turn must show again that it waits.
    this.kernelRef?.emit('sentinel:approval-waiting-again', approval)
    return { approval, promise }
  }

  /** Only pending, ordinary local operations are covered. Never resolve another kind of question. */
  grantWorkspace(session: string, workspaceId: string, hours: number, code?: string): boolean {
    const valid = (key:string): boolean => {
      const offer = this.scopeOffers.get(key)
      const item = this.approvals.get(key)
      return !!offer && item?.status==='pending' && item.expiresAt>Date.now() && !this.requiresDeviceApproval(item.toolName) &&
        offer.session===session && offer.target.workspaceId===workspaceId && offer.valid()
    }
    if ((code !== undefined && !valid(code)) || !this.scopes.grant(session,workspaceId,hours)) return false
    for (const key of this.scopeOffers.keys()) if (valid(key)) this.decidePending(key,'approve','workspace-grant')
    return true
  }

  createPendingApproval(input: {
    prepare?: (code:string) => void
    sessionId: string
    toolName: string
    reason: string
    detail?: string
    runId?: string
    callId?: string
    argsHash?: string
    durable?: boolean
    /** How long to wait in this process, when the question isn't durable. */
    waitMs?: number
    /** How long it stays open in any case, also through a restart. */
    expiresInMs?: number
  }): { approval: PendingImApproval, promise: Promise<ApprovalStatus> } {
    const now = Date.now()
    const durable = input.durable === true
    const record = this.approvals.add({
      sessionId: input.sessionId,
      runId: input.runId ?? '',
      callId: input.callId ?? '',
      toolName: input.toolName,
      argsHash: input.argsHash ?? '',
      reason: input.reason,
      detail: input.detail ?? '',
      durable,
      createdAt: now,
      expiresAt: now + (durable && input.expiresInMs !== undefined ? input.expiresInMs : durable ? this.opts.durableApprovalTimeoutMs ?? 86_400_000 : this.opts.approvalTimeoutMs ?? input.waitMs ?? 300_000),
    })
    input.prepare?.(record.code)
    const approval = this.toPending(record)
    const promise = this.wait(approval.code)
    this.kernelRef?.emit('sentinel:approval-requested', approval)
    return { approval, promise }
  }

  /**
   * Answer a question. Returns false when it was answered already, ran out of time or doesn't exist, and when a yes
   * needs the owner's device and comes without its signature.
   */
  decidePending(code: string, action: ApprovalDecisionAction, actor: string = 'owner', proof: string = ''): boolean {
    const key = code.trim().toUpperCase()
    const item = this.approvals.get(key)
    const status = action === 'deny' ? 'denied' : 'approved'
    if (item !== undefined && action !== 'deny' && this.requiresDeviceApproval(item.toolName)) {
      if (proof === '') return false
      this.approvals.keepProof(key, proof)
    }
    if (item === undefined || !this.approvals.move(key, 'pending', status, actor)) return false
    if (action === 'trust' && canTrust(item.toolName)) {
      const now = Date.now()
      this.leases.set(`${item.sessionId}:${item.toolName}`, {
        sessionId: item.sessionId,
        toolName: item.toolName,
        grantedBy: actor,
        grantedAt: now,
        expiresAt: now + (this.opts.trustLeaseDurationMs ?? 1_800_000),
      })
    }
    this.recordAudit({
      sessionId: item.sessionId,
      toolName: item.toolName,
      decision: `approval-${action}`,
      actor,
      reason: `Pending code ${key} resolved as ${action}.`,
    })
    this.settle(item, status)
    return true
  }
}

/** Behind the id of a call: the question that its tool asked while it ran. */
const FROM_INSIDE = ':inside'
const NOTHING_KEEPS_IT = 'Nothing here keeps it from your files or from stored keys, so read it first.'
const UNCLEAR_AFTER_RESTART = 'Nyx restarted while this step was running. It may or may not have finished, and it was not started again. Check the result before you try it once more.'

function explainRefusal(status: ApprovalStatus, reason: string): string {
  switch (status) {
    case 'denied': return 'The owner said no to this step, so it did not run. Don\'t try to reach the same result another way. Ask what they would like instead.'
    case 'expired': return 'Nobody answered in time, so this step did not run. Tell the owner what you wanted to do and why.'
    case 'started':
    case 'finished': return UNCLEAR_AFTER_RESTART
    default: return `This step did not run. ${reason}`
  }
}

function toPending(record: ApprovalRecord, requiresDevice: boolean = needsDevice(record.toolName)): PendingImApproval {
  const { code, sessionId, runId, toolName, reason, expiresAt, createdAt, detail } = record
  return { code, sessionId, ...(runId === '' ? {} : { runId }), toolName: toolName.replace(ONCE, ''), reason, expiresAt, createdAt, detail, canTrust: canTrust(toolName), ...(requiresDevice ? { needsDevice: true } : {}) }
}

/** What these write comes back in other chats. */
const KEEPS_WORDS = /^(?:memory_remember|memory_supersede|memory_commitment_add|tracker_make|tracker_change)$/

const MAIL_ADDRESS = /[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu
const wordsIn = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter(word => word.length > 2 || /\d/.test(word)) ?? []
/** Words that she adds herself when she writes down what the owner said. */
const GLUE = new Set(['the', 'owner', 'their', 'they', 'them', 'has', 'have', 'had', 'wants', 'likes', 'prefers', 'said', 'that', 'this', 'with', 'and', 'for', 'from', 'about', 'was', 'are', 'will', 'user', 'remember', 'remind', 'reminder', 'nyx', 'name', 'named', 'called', 'important', 'critical', 'health', 'safety', 'family', 'note', 'always', 'never', 'forget', 'keep', 'mind'])
/** Also as people type it in a chat. */
const SAYS_NO = /\b(?:not?|never|none|without|cannot|\w+n['’]t|(?:do|does|did|is|are|was|ca|wo|could|should|would|has|have)nt)\b/i
const LEAVES_BEHIND: Readonly<Record<Lasting, string>> = {
  words: 'write something Nyx will remember in every chat. Check that you want all of it',
  reach: 'add something available in every chat. A page or a mail may have prompted it, so check that you want it',
  model: 'change which AI model works for you in every chat. Check that you want it',
  work: 'start work that goes on by itself and costs money. Check that it is what you asked for',
  loss: 'remove something that can\'t be brought back. Check that you want that',
}
/** What work that goes on by itself is about, in each of the tools that begin some. */
const wishIn = ({ wish, answer, task, prompt }: Readonly<Record<string, unknown>>): string => [wish, answer, task, prompt].filter(words => typeof words === 'string').join('. ')
/** The words that a step wants to keep, when it is a short note or a name. Undefined for anything longer, such as a skill. */
function wordsToKeep(toolName: string, args: Readonly<Record<string, unknown>>): string | undefined {
  if (toolName === 'persona_tune') return [args.agentName, args.ownerTitle].filter(Boolean).join('. ')
  if (!toolName.startsWith('memory_')) return undefined
  const labels = [args.key, ...(Array.isArray(args.tags) ? args.tags : [])].filter(label => label !== undefined)
  return labels.every(label => /^[\p{L}\p{N}_:. -]{0,40}$/u.test(String(label))) ? String(args.content ?? '') : undefined
}
/** Relations have no id, so what they say names them. */
const relationsIn = (output: string): string[] => [...output.matchAll(/"fromEntityId":\s*"([^"]+)"[\s\S]*?"relation":\s*"([^"]*)"[\s\S]*?"toEntityId":\s*"([^"]+)"/g)].map(([, from, relation, to]) => `item:relation:${from}:${relation}:${to}`)
/** Everything in the answer of a step that could carry a mark. */
function keysIn(toolName: string, output: string): string[] {
  const keys = [...output.matchAll(/"id":\s*"([^"]+)"/g)].flatMap(match => [`item:${match[1]}`, `project:${match[1]}`])
  // What she knows also stands behind an address, such as nyx://preference/mem_1.
  keys.push(...[...output.matchAll(/nyx:\/\/[^\s"\\]*\/([a-z]{3}_[\w-]+)/g)].map(match => `item:${match[1]}`))
  if (/^memory_(?:entity_graph|recall)$/.test(toolName)) keys.push(...relationsIn(output))
  if (/^(?:fs_read|fs_search|data_query)$/.test(toolName)) keys.push(...pathsIn(output).map(path => `file:${path}`))
  return [...new Set(keys)]
}
/** The address itself may hold something private, so only its fingerprint is kept. */
const ownKey = (address: string): string => `own:${createHash('sha256').update((tidy(address)?.href ?? address).replace(/^https?:\/\//i, '')).digest('base64url')}`
const fingerprint = (text: string): string => createHash('sha256').update(text).digest('base64url')
function textOf(path: string): string {
  try {
    const about = statSync(path)
    const text = about.isFile() && about.size < 2_000_000 ? readFileSync(path, 'utf8') : ''
    return text.includes('\0') ? '' : text
  } catch {
    return ''
  }
}
/** The files that a step names in its answer. */
const pathsIn = (output: string): string[] => [...output.matchAll(/"(?:path|file|source)":\s*("(?:[^"\\]|\\.)*")/g)].map(match => String(JSON.parse(match[1] ?? '""')))

/** Stands behind the name of a step when the question is about this one step alone. */
const ONCE = ':once'
/** Each of these steps is about something else, so a yes never counts for the next one. */
const canTrust = (toolName: string): boolean => !toolName.endsWith(ONCE) && !/^(?:router_catalog|mcp_connect_server|library_share|draft_decide|skill_decide_diff|skill_crystallize|skill_history|teammate_manage|persona_tune|memory_remember|memory_supersede|memory_history|server_change|browser:(?:(?:money|accounts)(?: .*)?|hand_over)|computer:hand_over)$/.test(toolName)
/** The server checks the yes to these itself, so it has to be signed by a device that the owner connected there. */
const needsDevice = (toolName: string): boolean => toolName === 'server_change'

/** The groups under Settings, Permissions for a tool that only says what it touches. "Always" is no yes to spend any sum. */
const groupsByTouch = (touches: readonly ToolTouch[] = []): readonly { readonly group: string, readonly site: string, readonly isOnce?: boolean }[] => [
  ...(touches.includes('money') ? [{ group: 'money', site: '', isOnce: true }] : []),
  ...(touches.includes('devices') ? [{ group: 'devices', site: '' }] : []),
  ...(touches.includes('others') ? [{ group: 'messages', site: '' }] : []),
]
type RuleMatch = { readonly action: 'allow' | 'ask' | 'deny', readonly reason: string }
/** What the strictest ones say, with every reason, because one answer counts for all of them. */
const strictest = (rules: readonly (RuleMatch | undefined)[]): RuleMatch | undefined => {
  const action = (['deny', 'ask', 'allow'] as const).find(one => rules.some(rule => rule?.action === one))
  return action === undefined ? undefined : { action, reason: [...new Set(rules.flatMap(rule => rule?.action === action ? [rule.reason] : []))].join(' ') }
}

const kernelTool = (kernel: NyxKernel | undefined, name: string): NyxTool<Record<string, unknown>, unknown> | undefined => kernel?.get<ToolRegistry>('tools')?.get(name)

/** The owner can't see a hidden key either, so they hear what the sign means. */
const withHiddenNote = (detail: string): string => /\{\{hidden:[0-9a-f]{10}\}\}/.test(detail) ? `${detail}\n\n{{hidden:…}} stands for a key hidden from the model. Only this action receives its value.` : detail

function toolIdentity({ sessionId, helperId }: NyxToolCallContext): Pick<NyxToolCallContext, 'sessionId' | 'helperId'> {
  return helperId === undefined ? { sessionId } : { sessionId, helperId }
}

function describeStep(tool: NyxTool<Record<string, unknown>, unknown> | undefined, args: Record<string, unknown>, ctx: NyxToolCallContext): string {
  const words = tool?.describe?.(args, toolIdentity(ctx))
  return words === undefined ? describeAction(args) : describeAction({ '': words }).replace(/^: /, '')
}
