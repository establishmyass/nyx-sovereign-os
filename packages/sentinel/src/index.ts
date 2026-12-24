/**
 * @nyx-os/sentinel — Catastrophic guardrails, rate breaker, SHA-256 audit ledger,
 * trust leases, CaMeL taint tracking, Microsoft Spotlighting, Anti-Zombie-Agent write lock,
 * and Lethal Trifecta egress firewall.
 * @module @nyx-os/sentinel
 */

import { createHash } from 'node:crypto'
import {
  BaseNyxService,
  defineTool,
  type Disposer,
  type NyxKernel,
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
  isUntrustedSourceTool,
  spotlightUntrustedText,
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
import type {
  ApprovalDecisionAction,
  AuditEntry,
  AuditVerifyResult,
  PendingImApproval,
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
export { DEFAULT_POLICY_GROUPS, buildPolicyRules, readPolicyChoices } from './default-policy.ts'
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
  private compiledRules: CompiledSentinelRule[]
  private readonly breaker: RateCircuitBreaker
  private readonly taintTracker = new CaMeLTaintTracker()
  private readonly addresses = new AddressBook()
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
        detail: describeAction(req.args),
        runId,
        callId,
        argsHash,
        durable: req.ctx.durable === true,
      })
      : this.waitAgain(earlier)
    const status = await this.waitForDecision(approval, promise, req.ctx.signal)
    if (status === 'approved') {
      // Only one attempt gets past this line, also when two processes try.
      if (this.approvals.move(approval.code, 'approved', 'started')) {
        this.startedSteps.set(`${runId}:${callId}`, approval.code)
        return next(req)
      }
      return { allow: false, reason: UNCLEAR_AFTER_RESTART, args: req.args }
    }
    return { allow: false, reason: explainRefusal(status, reason), args: req.args }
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

        const ruleMatch = evaluatePolicyRules(this.compiledRules, req.toolName, argsText, {
          args: req.args,
          runsCommands: kernel.get<ToolRegistry>('tools')?.get(req.toolName)?.runsCommands === true,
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
          this.taintTracker.markPrivateAccess(req.ctx.sessionId)
        }

        const activeTaint = this.taintTracker.inspectSession(req.ctx.sessionId)
        const leaseActive = this.hasActiveLease(req.ctx.sessionId, req.toolName)
        if (activeTaint !== undefined && isPrivilegedSinkTool(req.toolName, req.args) && activeTaint.suspicious) {
          const reason = `Something she read with ${activeTaint.sourceTool} looks like an attempt to give her orders (${activeTaint.matchedRule ?? 'suspicious text'}). Check that this step is what you want.`
          return this.handleAskHold(req, 'camel-ask', reason, next)
        }

        if (
          this.taintTracker.hasPrivateAccess(req.ctx.sessionId)
          && activeTaint !== undefined
          && isExternalEgressSinkTool(req.toolName, req.args)
          && !leaseActive
        ) {
          const reason = `She has seen private data and outside content (${activeTaint.sourceTool}) in this chat, and now wants to send something out. Check that it holds nothing private.`
          return this.handleAskHold(req, 'camel-trifecta-ask', reason, next)
        }

        if (
          req.toolName === 'web_fetch'
          && activeTaint !== undefined
          && this.taintTracker.hasPrivateAccess(req.ctx.sessionId)
          && this.addresses.couldCarry(req.ctx.sessionId, String((req.args as { url?: unknown }).url ?? ''), activeTaint.suspicious)
          && !leaseActive
        ) {
          return this.handleAskHold(req, 'camel-address-ask', 'She has seen private data in this chat, and now wants to open an address that she put together herself. An address can carry data away, so check that it holds nothing private.', next)
        }

        if (ruleMatch?.action === 'ask' && !leaseActive) {
          return this.handleAskHold(req, 'ask', ruleMatch.reason, next)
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
        const isOutside = isUntrustedSourceTool(event.toolName)
        this.addresses.note(event.ctx.sessionId, event.output, isOutside)
        if (!isOutside) return next(event)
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

  /** Replace the policy rules, for example after the owner changed what needs approval. */
  setRules(rules: readonly SentinelRule[]): void {
    this.compiledRules = compileSentinelRules(rules)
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

  /** The conversation holds something private now, so the shield watches what leaves it together with outside content. */
  notePrivateAccess(sessionId: string): void { this.taintTracker.markPrivateAccess(sessionId) }

  /** Addresses that the owner wrote themselves are theirs to open. */
  noteOwnerWords(sessionId: string, text: string): void { this.addresses.note(sessionId, text, false) }

  taintStatus(): SessionTaintSnapshot[] { return this.taintTracker.listActive() }
  clearTaint(sessionId: string): boolean { return this.taintTracker.clearTaint(sessionId) }

  /**
   * Bring back what the shield knew about a conversation before a restart, from its own transcript.
   * Without this, text that tried to give her orders would be forgotten while its run goes on.
   */
  recallSession(sessionId: string, results: readonly { readonly toolName: string, readonly output: string }[]): void {
    for (const { toolName, output } of results) {
      this.addresses.note(sessionId, output, isUntrustedSourceTool(toolName))
      if (isPrivateDataSourceTool(toolName)) this.taintTracker.markPrivateAccess(sessionId)
      if (!isUntrustedSourceTool(toolName)) continue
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
      expiresAt: now + (durable ? this.opts.durableApprovalTimeoutMs ?? 86_400_000 : this.opts.approvalTimeoutMs ?? 300_000),
    }))
    const promise = this.wait(approval.code)
    this.kernelRef?.emit('sentinel:approval-requested', approval)
    return { approval, promise }
  }

  /** Answer a question. Returns false when it was answered already, ran out of time or doesn't exist. */
  decidePending(code: string, action: ApprovalDecisionAction, actor: string = 'owner'): boolean {
    const key = code.trim().toUpperCase()
    const item = this.approvals.get(key)
    const status = action === 'deny' ? 'denied' : 'approved'
    if (item === undefined || !this.approvals.move(key, 'pending', status, actor)) return false
    if (action === 'trust') {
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
  return { code, sessionId, ...(runId === '' ? {} : { runId }), toolName, reason, expiresAt, createdAt, detail }
}
