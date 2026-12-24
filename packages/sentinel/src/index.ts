/**
 * @nyx-os/sentinel — Catastrophic guardrails, rate breaker, SHA-256 audit ledger,
 * trust leases, CaMeL taint tracking, Microsoft Spotlighting, Anti-Zombie-Agent write lock,
 * and Lethal Trifecta egress firewall.
 * @module @nyx-os/sentinel
 */

import { randomBytes } from 'node:crypto'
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
import { SentinelAuditLedger } from './audit.ts'
import {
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
export { DEFAULT_POLICY_GROUPS, buildPolicyRules } from './default-policy.ts'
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
  readonly approvalTimeoutMs?: number
  readonly trustLeaseDurationMs?: number
  readonly registerTools?: boolean
  readonly blockOnAsk?: boolean
}

export class NyxSentinelService extends BaseNyxService {
  private readonly opts: NyxSentinelOptions
  private readonly compiledRules: CompiledSentinelRule[]
  private readonly breaker: RateCircuitBreaker
  private readonly taintTracker = new CaMeLTaintTracker()
  private readonly leases = new Map<string, TrustLease>()
  private readonly pending = new Map<string, PendingImApproval & { resolve: (d: ApprovalDecisionAction) => void }>()
  private readonly disposers: Disposer[] = []
  private auditLedger: SentinelAuditLedger | undefined

  constructor(options: NyxSentinelOptions = {}) {
    super('sentinel')
    this.opts = options
    this.compiledRules = compileSentinelRules(options.rules ?? [])
    this.breaker = new RateCircuitBreaker(options.maxCallsPerWindow ?? 120, options.windowMs ?? 60_000)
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
    const { approval, promise } = this.createPendingApproval({
      sessionId: req.ctx.sessionId,
      toolName: req.toolName,
      reason,
      detail: describeAction(req.args),
    })
    const timeoutMs = this.opts.approvalTimeoutMs ?? 300_000
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const resolved = await new Promise<ApprovalDecisionAction | 'timeout' | 'aborted'>((resolve) => {
      timer = setTimeout(() => {
        this.pending.delete(approval.code)
        resolve('timeout')
      }, timeoutMs)
      timer.unref?.()
      if (req.ctx.signal !== undefined) {
        if (req.ctx.signal.aborted) {
          this.pending.delete(approval.code)
          resolve('aborted')
          return
        }
        onAbort = () => {
          this.pending.delete(approval.code)
          resolve('aborted')
        }
        req.ctx.signal.addEventListener('abort', onAbort, { once: true })
      }
      void promise.then(resolve)
    }).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined && req.ctx.signal !== undefined) {
        req.ctx.signal.removeEventListener('abort', onAbort)
      }
    })
    if (resolved === 'approve' || resolved === 'trust') {
      return next(req)
    }
    return {
      allow: false,
      reason: `Sentinel request [${approval.code}] ${resolved === 'timeout' ? 'timed out' : (resolved === 'aborted' ? 'aborted' : 'denied')}: ${reason}`,
      args: req.args,
    }
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.auditLedger = new SentinelAuditLedger(this.opts.auditDbPath ?? ':memory:')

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
        if (!isUntrustedSourceTool(event.toolName)) return next(event)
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
          description: 'Inspect SHA-256 audit chain integrity, rate breaker, pending approvals, leases, and CaMeL taints.',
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

  taintStatus(): SessionTaintSnapshot[] { return this.taintTracker.listActive() }
  clearTaint(sessionId: string): boolean { return this.taintTracker.clearTaint(sessionId) }

  pendingApprovals(): PendingImApproval[] {
    return [...this.pending.values()].map(({ resolve: _r, ...rest }) => rest)
  }

  createPendingApproval(input: { sessionId: string; toolName: string; reason: string; detail?: string }): {
    approval: PendingImApproval
    promise: Promise<ApprovalDecisionAction>
  } {
    const code = randomBytes(3).toString('hex').toUpperCase()
    const expiresAt = Date.now() + (this.opts.approvalTimeoutMs ?? 300_000)
    let resolver!: (d: ApprovalDecisionAction) => void
    const promise = new Promise<ApprovalDecisionAction>((resolve) => { resolver = resolve })
    const approval: PendingImApproval = { code, sessionId: input.sessionId, toolName: input.toolName, reason: input.reason, expiresAt, detail: input.detail ?? '' }
    this.pending.set(code, { ...approval, resolve: resolver })
    this.kernelRef?.emit('sentinel:approval-requested', approval)
    return { approval, promise }
  }

  decidePending(code: string, action: ApprovalDecisionAction, actor: string = 'owner'): boolean {
    const key = code.trim().toUpperCase()
    const item = this.pending.get(key)
    if (item === undefined) return false
    this.pending.delete(key)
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
    item.resolve(action)
    return true
  }
}
