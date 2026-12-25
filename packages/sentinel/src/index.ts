/**
 * @nyx-os/sentinel — Catastrophic guardrails, rate breaker, SHA-256 audit ledger,
 * trust leases, CaMeL taint tracking, Microsoft Spotlighting, Anti-Zombie-Agent write lock,
 * and Lethal Trifecta egress firewall.
 * @module @nyx-os/sentinel
 */

import { readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import {
  BaseNyxService,
  defineTool,
  type Disposer,
  type NyxKernel,
  type NyxTool,
  type NyxToolCallContext,
  type ToolPostExecuteEvent,
  type ToolPreExecuteDecision,
  type ToolPreExecuteRequest,
  type ToolRegistry,
} from '@nyx-os/kernel'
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
  spotlightUntrustedText,
  tidy,
  writesLastingWords,
  type SessionTaintSnapshot,
} from './camel-shield.ts'
import {
  RateCircuitBreaker,
  collectArgumentText,
  compileSentinelRules,
  describeAction,
  evaluatePolicyRules,
  matchCatastrophicBlock,
  redactSecrets,
  serializeArgs,
  type CompiledSentinelRule,
} from './rules.ts'
import { buildPolicyRules, policyActions } from './default-policy.ts'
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
export { DEFAULT_POLICY_GROUPS, buildPolicyRules, readOwnChoices, readPolicy } from './default-policy.ts'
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

export interface NyxSentinelOptions {
  readonly auditDbPath?: string
  readonly maxCallsPerWindow?: number
  readonly windowMs?: number
  readonly rules?: readonly SentinelRule[]
  /** What the owner allows, read again at each step, so a change counts at once. Goes before `rules`. */
  readonly policy?: () => readonly PolicyChoice[]
  /** Folder that rules on file paths treat as her own. */
  readonly workspaceRoot?: string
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
  private compiledRules: readonly CompiledSentinelRule[]
  private compiledFor = ''
  private readonly breaker: RateCircuitBreaker
  private taintTracker = new CaMeLTaintTracker()
  private readonly addresses = new AddressBook()
  private readonly ownerWords = new Map<string, string>()
  private readonly leases = new Map<string, TrustLease>()
  /** Calls in this process that wait for an answer. */
  private readonly waiting = new Map<string, (status: ApprovalStatus) => void>()
  private readonly startedSteps = new Map<string, string>()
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
  ): Promise<ToolPreExecuteDecision> {
    this.recordAudit({
      sessionId: req.ctx.sessionId,
      toolName: req.toolName,
      decision: decisionTag,
      actor: req.ctx.actor,
      reason,
    })
    if (this.opts.blockOnAsk !== true) {
      return { allow: false, reason, args: req.args }
    }
    const { runId = '', callId = '' } = req.ctx
    const argsHash = createHash('sha256').update(JSON.stringify(req.args)).digest('hex')
    // After a restart the same call comes back here, and its question is already on file.
    const earlier = this.approvals.forCall(runId, callId)
    if (earlier !== undefined && earlier.argsHash !== argsHash) {
      return { allow: false, reason: 'This step changed after it was shown to the owner, so it did not run.', args: req.args }
    }
    const { approval, promise } = earlier === undefined
      ? this.createPendingApproval({
        sessionId: req.ctx.sessionId,
        toolName: req.toolName,
        reason,
        detail: describeStep(kernelTool(this.kernelRef, req.toolName), req.args),
        runId,
        callId,
        argsHash,
        durable: req.ctx.durable === true,
      })
      : this.waitAgain(earlier)
    const status = await this.waitForDecision(approval, promise, req.ctx.signal)
    if (status === 'approved') {
      if (this.takeStep(approval.code, runId, callId)) return next(req)
      return { allow: false, reason: UNCLEAR_AFTER_RESTART, args: req.args }
    }
    return { allow: false, reason: explainRefusal(status, reason), args: req.args }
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
    ctx: Pick<NyxToolCallContext, 'sessionId' | 'actor' | 'runId' | 'callId' | 'durable' | 'signal'>,
    reason: string,
    prepare: () => Promise<{ readonly id: string, readonly detail: string }>,
  ): Promise<{ readonly id: string, readonly proof: string }> {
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
        ? ` Something she read with ${mark.sourceTool} looks like an attempt to give her orders. Say yes only if you asked for this yourself.`
        : ` She read outside content in this chat (${mark.sourceTool}), so check that you want this.`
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
    input: { sessionId: string, toolName: string, reason: string, detail?: string, runId?: string },
    signal?: AbortSignal,
  ): Promise<ApprovalStatus> {
    const { approval, promise } = this.createPendingApproval(input)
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
      kernel.intercept<ToolPreExecuteRequest, ToolPreExecuteDecision>('tools:pre-execute', async (req, next) => {
        const argsText = redactSecrets(serializeArgs(req.args))
        // Check the arguments whole and unmasked. `argsText` is cut and redacted for the records.
        const catastrophic = matchCatastrophicBlock(req.toolName, collectArgumentText(req.args))
        if (catastrophic !== undefined) {
          this.recordAudit({
            sessionId: req.ctx.sessionId,
            toolName: req.toolName,
            decision: 'deny',
            actor: req.ctx.actor,
            reason: catastrophic,
            argsPreview: argsText.slice(0, 200),
          })
          return { allow: false, reason: `Sentinel blocked catastrophic action: ${catastrophic}`, args: req.args }
        }

        if (!this.breaker.allow()) {
          const reason = 'Sentinel rate circuit breaker tripped.'
          this.recordAudit({
            sessionId: req.ctx.sessionId,
            toolName: req.toolName,
            decision: 'rate-limit',
            actor: req.ctx.actor,
            reason,
          })
          return { allow: false, reason, args: req.args }
        }

        const tool = kernel.get<ToolRegistry>('tools')?.get(req.toolName)
        const ruleMatch = evaluatePolicyRules(this.currentRules(), req.toolName, argsText, {
          args: req.args,
          runsCommands: tool?.runsCommands === true,
          ...(this.opts.workspaceRoot === undefined ? {} : { workspaceRoot: this.opts.workspaceRoot }),
        })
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

        if (isPrivateDataSourceTool(req.toolName)) {
          this.taintTracker.markPrivateAccess(req.ctx.sessionId, true)
        }

        const { sessionId } = req.ctx
        const activeTaint = this.taintTracker.inspectSession(sessionId)
        const leaseActive = this.hasActiveLease(sessionId, req.toolName)
        const isFresh = this.taintTracker.isFresh(sessionId)
        const isMinor = isMinorStep(req.toolName, req.args) && !(isFresh && (activeTaint?.suspicious === true || this.taintTracker.hasReadPrivate(sessionId)))
        if (activeTaint?.suspicious === true && isPrivilegedSinkTool(req.toolName, req.args) && !isMinor) {
          const reason = `Something she read with ${activeTaint.sourceTool} looks like an attempt to give her orders (${activeTaint.matchedRule ?? 'suspicious text'}). Check that this step is what you want.`
          return this.handleAskHold(req, 'camel-ask', reason, next)
        }

        if (activeTaint !== undefined && writesLastingWords(req.toolName, req.args) && !leaseActive) {
          return this.handleAskHold(req, 'camel-lasting-ask', `She read outside content in this chat (${activeTaint.sourceTool}), and now wants to write something that she will keep in mind in every chat. Check that you want all of it.`, next)
        }

        if (activeTaint !== undefined && !leaseActive && this.taintTracker.hasPrivateAccess(sessionId)) {
          if (isExternalEgressSinkTool(req.toolName, req.args) && !isMinor) {
            return this.handleAskHold(req, 'camel-trifecta-ask', `She has seen private data and outside content (${activeTaint.sourceTool}) in this chat, and now wants to ${req.toolName === 'mesh_iot_control' ? 'change something at home. Check that you want it' : 'send something out. Check that it holds nothing private'}.`, next)
          }
          const others = tool?.seenByOthers?.(req.args)
          if (others !== undefined) {
            return this.handleAskHold(req, 'camel-shared-ask', `${others} She has seen outside content (${activeTaint.sourceTool}) in this chat, so check that this holds nothing private.`, next)
          }
          // A chat app opens the links in a message by itself, to show what is behind them.
          const opens = /^(?:mcp|custom)_/.test(req.toolName) ? this.addresses.opened(req.args) : req.toolName === 'web_fetch' ? [String(req.args.url ?? '')] : req.toolName === 'channel_send' || req.toolName === 'pulse_notify' ? this.addresses.links(`${String(req.args.text ?? '')} ${String(req.args.title ?? '')} ${String(req.args.body ?? '')}`) : []
          if (opens.some(address => this.addresses.couldCarry(sessionId, address, activeTaint.suspicious))) {
            return this.handleAskHold(req, 'camel-address-ask', 'She has seen private data in this chat, and now wants to open an address that she put together herself. An address can carry data away, so check that it holds nothing private.', (approved) => {
              // The owner saw this very address, so a plan that opens it again tomorrow needn't ask again.
              this.trustAddresses(opens.join('\n'))
              this.addresses.note(sessionId, opens.join('\n'), true, () => true)
              return next(approved)
            })
          }
        }

        const own = tool?.needsYes?.(req.args)
        if (own !== undefined || (ruleMatch?.action === 'ask' && !leaseActive)) {
          return this.handleAskHold(req, 'ask', own ?? ruleMatch?.reason ?? '', next)
        }

        this.recordAudit({
          sessionId: req.ctx.sessionId,
          toolName: req.toolName,
          decision: 'allow',
          actor: req.ctx.actor,
          reason: leaseActive ? 'trust-lease' : 'policy-ok',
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
        this.carryMark(event)
        this.pickUpMarks(event)
        // What her own tools say is no proof that somebody gave her an address: she may have written it herself.
        if (!isUntrustedSourceTool(event.toolName, event.args, event.output)) return next(event)
        // What went wrong repeats what she typed.
        if (event.ok) this.noteOutput(event.ctx.sessionId, event.toolName, event.output)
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
          description: 'See the safety log, open questions to the owner and what they allowed for a while.',
          parameters: {},
          execute: () => ({
            audit: this.verifyAuditChain(),
            breaker: this.breakerSnapshot(),
            pending: this.pendingApprovals(),
            leases: this.activeTrustLeases(),
            taints: this.taintStatus(),
          }),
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

  private currentRules(): readonly CompiledSentinelRule[] {
    if (this.opts.policy === undefined) return this.compiledRules
    const actions = policyActions(this.opts.policy())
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
    if (this.opts.policy?.().find(group => group.id === groupId)?.choice !== 'allow') return false
    const mark = this.taintTracker.inspectSession(sessionId)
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

  /** What was made after reading outside content stays marked, and so does the work on it. */
  private carryMark({ toolName, args, output, ok, ctx }: ToolPostExecuteEvent): void {
    if (!ok) return
    const id = /"id":\s*"([^"]+)"/.exec(output)?.[1]
    const isMarked = this.taintTracker.inspectSession(ctx.sessionId) !== undefined
    const mark = (key: string): void => { this.taintTracker.pass(ctx.sessionId, key) }
    // A change of a part of a file or a page answers with what stands there now.
    if (isMarked && !isUntrustedSourceTool(toolName, args)) this.noteHerWords(ctx.sessionId, `${collectArgumentText(args)}\n${/^(?:fs_edit|artifact_publish)$/.test(toolName) ? output.replaceAll('\\n', '\n') : ''}`)
    if (toolName === 'fs_write' || toolName === 'fs_edit') {
      const key = `file:${pathsIn(output)[0] ?? ''}`
      if (isMarked) mark(key)
      // Nothing of the old file is left.
      else if (toolName === 'fs_write') this.taintTracker.clearTaint(key)
      return
    }
    if (!isMarked) return
    if (toolName === 'schedule_manage' && (args.op === undefined || args.op === 'create' || args.op === 'update')) {
      const plan = id ?? String(args.id ?? '')
      if (plan !== '') mark(`plan:${plan}`)
    } else if (toolName.startsWith('mission_') && toolName !== 'mission_list') {
      const project = id ?? String(args.missionId ?? args.id ?? '')
      if (project !== '') mark(`project:${project}`)
    } else if (toolName === 'memory_entity_link') {
      for (const key of relationsIn(output)) mark(key)
    } else if (id !== undefined && KEEPS_WORDS.test(toolName) && args.pinned !== true && !(toolName === 'tracker_change' && args.title === undefined && args.columns === undefined)) {
      // A pinned memory was shown to the owner as a whole. What they said themselves is no outside text either.
      if (toolName.startsWith('memory_') && this.isOwnersOwn(ctx.sessionId, String(args.content ?? args.title ?? ''))) return
      mark(`item:${id}`)
    }
  }

  /** She reads something in one chat that came out of outside text in another. So it is outside text here too. */
  private pickUpMarks({ toolName, args, output, ok, ctx }: ToolPostExecuteEvent): void {
    if (!ok) return
    const marked = keysIn(toolName, output).filter(key => this.taintTracker.inspectSession(key) !== undefined)
    for (const key of marked) this.passMarks(key, ctx.sessionId)
    // A file or a memory of the owner's own can hold links, and those are given too.
    if ((marked.length > 0 || /^(?:fs_read|memory_recall)$/.test(toolName)) && !isUntrustedSourceTool(toolName, args, output)) this.noteFromHers(ctx.sessionId, output, marked.length > 0, toolName)
  }

  /**
   * She could write down an address with private words in it, and open it later as one that she only read. So the shield
   * remembers each address that she put together in a chat with outside text, wherever she writes it.
   */
  noteHerWords(sessionId: string, text: string): void {
    const mark = this.taintTracker.inspectSession(sessionId)
    if (mark === undefined) return
    for (const address of this.addresses.in(text)) if (this.addresses.couldCarry(sessionId, address, mark.suspicious)) this.taintTracker.pass(sessionId, ownKey(address))
  }

  /**
   * Note the addresses in her own notes as given, but not the ones that she put together. A step that reads files can
   * show a part of an address, or put one together. So only one that stands whole in the file counts.
   */
  private noteFromHers(sessionId: string, text: string, isOutside: boolean, toolName: string = ''): void {
    let whole: Set<string> | undefined
    if (toolName === 'session_recall') whole = new Set()
    else if (/^(?:fs_read|fs_search|data_query)$/.test(toolName)) {
      const files = pathsIn(text).slice(0, 20).map(textOf)
      // The text of a PDF or a Word file can't be compared.
      if (toolName !== 'fs_read' || (files[0] ?? '') !== '') whole = new Set(files.flatMap(file => this.addresses.in(file)))
    }
    this.addresses.note(sessionId, text, isOutside, address => whole?.has(address) !== false && this.taintTracker.inspectSession(ownKey(address)) === undefined)
  }

  /** An unmarked plan is the owner's, or was made without outside text in sight. So are the addresses in it. */
  noteGiven(sessionId: string, text: string): void { this.noteFromHers(sessionId, text, false) }

  /** The owner saw this and saved it, with the addresses in it. */
  trustAddresses(text: string): void { for (const address of this.addresses.in(text)) this.taintTracker.clearTaint(ownKey(address)) }

  private noteOutput(sessionId: string, toolName: string, output: string): void {
    if (/^(?:session_recall|library_look|fs_|data_query)/.test(toolName)) this.noteFromHers(sessionId, output, true, toolName)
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
  hasOutsideText(sessionId: string): boolean { return this.taintTracker.inspectSession(sessionId) !== undefined }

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
    if (/\b(?:not?|never|none|without|cannot|\w+n['’]t)\b/i.test(content) && !/\b(?:not?|never|none|without|cannot|\w+n['’]t)\b/i.test(this.ownerWords.get(sessionId) ?? '')) return false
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
  }

  /** Text that anyone may have written came into a conversation without a tool, such as a file or a call from outside. */
  noteOutside(sessionId: string, source: string, text: string): void { this.recallSession(sessionId, [{ toolName: source, output: text }]) }

  /** Whether the shield has looked at this conversation since the start of the program. */
  knows(sessionId: string): boolean { return this.addresses.knows(sessionId) }

  /** The conversation holds something private now, so the shield watches what leaves it together with outside content. */
  notePrivateAccess(sessionId: string, hasRead: boolean = true): void { this.taintTracker.markPrivateAccess(sessionId, hasRead) }

  /** Addresses that the owner wrote themselves are theirs to open. */
  noteOwnerWords(sessionId: string, text: string): void {
    this.trustAddresses(text)
    this.addresses.note(sessionId, text, false)
    if (this.ownerWords.size > 500) this.ownerWords.delete(this.ownerWords.keys().next().value ?? '')
    this.ownerWords.set(sessionId, `${this.ownerWords.get(sessionId) ?? ''}\n${text}`.slice(-20_000))
  }

  taintStatus(): SessionTaintSnapshot[] { return this.taintTracker.listActive() }
  clearTaint(sessionId: string): boolean { return this.taintTracker.clearTaint(sessionId) }

  /**
   * Bring back what the shield knew about a conversation before a restart, from its own transcript.
   * Without this, text that tried to give her orders would be forgotten while its run goes on.
   */
  recallSession(sessionId: string, results: readonly { readonly toolName: string, readonly output: string }[]): void {
    for (const { toolName, output } of results) {
      if (isPrivateDataSourceTool(toolName)) this.taintTracker.markPrivateAccess(sessionId, true)
      if (!isUntrustedSourceTool(toolName, undefined, output)) continue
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
      .map(toPending)
  }

  /** The latest questions and how each one ended, newest first. */
  recentApprovals(limit: number = 30): ApprovalRecord[] {
    return this.approvals.list(undefined, Math.max(1, Math.min(200, limit)))
  }

  /** The question that belongs to one tool call, if there was one. */
  approvalForCall(runId: string, callId: string): ApprovalRecord | undefined {
    return this.approvals.forCall(runId, callId)
  }

  /** Keep lasting questions open while the program stops. Call it before the runs are cut. */
  prepareShutdown(): void {
    this.shuttingDown = true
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
    if (record.status !== 'pending') return { approval: toPending(record), promise: Promise.resolve(record.status) }
    const approval = toPending(record)
    const promise = this.wait(record.code)
    // Not a new question, so nobody gets a second alert. But the turn must show again that it waits.
    this.kernelRef?.emit('sentinel:approval-waiting-again', approval)
    return { approval, promise }
  }

  createPendingApproval(input: {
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
  }): { approval: PendingImApproval, promise: Promise<ApprovalStatus> } {
    const now = Date.now()
    const durable = input.durable === true
    const approval = toPending(this.approvals.add({
      sessionId: input.sessionId,
      runId: input.runId ?? '',
      callId: input.callId ?? '',
      toolName: input.toolName,
      argsHash: input.argsHash ?? '',
      reason: input.reason,
      detail: input.detail ?? '',
      durable,
      createdAt: now,
      expiresAt: now + (durable ? this.opts.durableApprovalTimeoutMs ?? 86_400_000 : this.opts.approvalTimeoutMs ?? input.waitMs ?? 300_000),
    }))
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
    if (item !== undefined && action !== 'deny' && needsDevice(item.toolName)) {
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

function toPending(record: ApprovalRecord): PendingImApproval {
  const { code, sessionId, runId, toolName, reason, expiresAt, createdAt, detail } = record
  return { code, sessionId, ...(runId === '' ? {} : { runId }), toolName, reason, expiresAt, createdAt, detail, canTrust: canTrust(toolName), ...(needsDevice(toolName) ? { needsDevice: true } : {}) }
}

/** What these write comes back in other chats. */
const KEEPS_WORDS = /^(?:memory_remember|memory_supersede|memory_commitment_add|tracker_make|tracker_change)$/

const MAIL_ADDRESS = /[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu
const wordsIn = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter(word => word.length > 2 || /\d/.test(word)) ?? []
/** Words that she adds herself when she writes down what the owner said. */
const GLUE = new Set(['the', 'owner', 'their', 'they', 'them', 'has', 'have', 'had', 'wants', 'likes', 'prefers', 'said', 'that', 'this', 'with', 'and', 'for', 'from', 'about', 'was', 'are', 'will', 'user', 'remember', 'remind', 'reminder', 'nyx'])
/** Relations have no id, so what they say names them. */
const relationsIn = (output: string): string[] => [...output.matchAll(/"fromEntityId":\s*"([^"]+)"[\s\S]*?"relation":\s*"([^"]*)"[\s\S]*?"toEntityId":\s*"([^"]+)"/g)].map(([, from, relation, to]) => `item:relation:${from}:${relation}:${to}`)
/** Everything in the answer of a step that could carry a mark. */
function keysIn(toolName: string, output: string): string[] {
  const keys = [...output.matchAll(/"(?:id|missionId)":\s*"([^"]+)"/g)].flatMap(match => [`item:${match[1]}`, `project:${match[1]}`])
  if (toolName === 'memory_entity_graph') keys.push(...relationsIn(output))
  if (/^(?:fs_read|fs_search|data_query)$/.test(toolName)) keys.push(...pathsIn(output).map(path => `file:${path}`))
  return [...new Set(keys)]
}
/** The address itself may hold something private, so only its fingerprint is kept. */
const ownKey = (address: string): string => `own:${createHash('sha256').update((tidy(address)?.href ?? address).replace(/^https?:\/\//i, '')).digest('base64url')}`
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

/** Each of these steps is about something else, so a yes never counts for the next one. */
const canTrust = (toolName: string): boolean => !/^(?:forge_create_tool|mcp_connect_server|library_share|draft_decide|skill_decide_diff|skill_crystallize|teammate_manage|persona_tune|memory_remember|memory_supersede|server_change)$/.test(toolName)
/** The server checks the yes to these itself, so it has to be signed by a device that the owner connected there. */
const needsDevice = (toolName: string): boolean => toolName === 'server_change'

const kernelTool = (kernel: NyxKernel | undefined, name: string): NyxTool<Record<string, unknown>, unknown> | undefined => kernel?.get<ToolRegistry>('tools')?.get(name)

function describeStep(tool: NyxTool<Record<string, unknown>, unknown> | undefined, args: Record<string, unknown>): string {
  const words = tool?.describe?.(args)
  return words === undefined ? describeAction(args) : describeAction({ '': words }).replace(/^: /, '')
}
