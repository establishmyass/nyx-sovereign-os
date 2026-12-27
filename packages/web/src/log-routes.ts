/**
 * What she did, step by step, and whether she was allowed to: the safety log for the owner to read. Also what they
 * allowed for a while, and the chats that hold text from outside.
 * @module @nyx-os/web/log-routes
 */

import type { NyxAgentService } from '@nyx-os/agent'
import type { Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import type { ApprovalRecord, AuditEntry, NyxSentinelService } from '@nyx-os/sentinel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

type Outcome = 'done' | 'trusted' | 'yes' | 'no' | 'waiting' | 'unanswered' | 'blocked' | 'warning'

interface LoggedStep {
  readonly id: number
  readonly at: number
  readonly tool: string
  readonly outcome: Outcome
  /** Why she asked, or why it was blocked. */
  readonly why: string
  /** The exact step, cut to a line. */
  readonly step: string
  readonly chat: string
  readonly chatId: string
}

/** The reason stands before the arguments, which come in brackets at the end. */
function splitReason(reason: string): { why: string, step: string } {
  const at = reason.indexOf(' [')
  return at === -1 || !reason.endsWith(']') ? { why: reason, step: '' } : { why: reason.slice(0, at), step: reason.slice(at + 2, -1) }
}

export function registerLogRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const sentinel = (): NyxSentinelService => kernel.require<NyxSentinelService>('sentinel')
  const names = (): Map<string, string> => new Map(kernel.require<NyxAgentService>('agent').listSessions(500).map(({ id, title }) => [id, title]))

  const readSteps = (chats: ReadonlyMap<string, string>): LoggedStep[] => {
    // A question about her browser names the kind of step too, such as "browser:messages shop.example".
    const toolOf = (name: string): string => name.split(':')[0] ?? name
    const isSame = (a: { sessionId: string, toolName: string }, b: { sessionId: string, toolName: string }): boolean => a.sessionId === b.sessionId && toolOf(a.toolName) === toolOf(b.toolName)
    const waiting = new Set(sentinel().pendingApprovals().map(item => item.code))
    const entries = sentinel().recentAudit(200)
    const questions = sentinel().recentApprovals(200)
    const isAsking = (entry: AuditEntry): boolean => /(?:^|-)ask$/.test(entry.decision)
    /** The question of a step is the one from the same moment. After a restart she asks the same one again. */
    const asked = new Map<number, ApprovalRecord>()
    for (const question of questions) {
      const near = entries.filter(entry => isAsking(entry) && !asked.has(entry.seq) && isSame(question, entry) && Math.abs(question.createdAt - entry.timestamp) < 5000)
      const [first] = near.toSorted((a, b) => Math.abs(question.createdAt - a.timestamp) - Math.abs(question.createdAt - b.timestamp))
      if (first !== undefined) asked.set(first.seq, question)
    }
    const isAskedAgain = (entry: AuditEntry): boolean => questions.some(question => isSame(question, entry) && question.createdAt < entry.timestamp && (question.decidedAt === 0 ? waiting.has(question.code) : question.decidedAt >= entry.timestamp))
    /** Answers whose question comes further down, because the newest stands first. */
    const answers: AuditEntry[] = []
    const steps: LoggedStep[] = []
    for (const entry of entries) {
      if (entry.decision.startsWith('approval-')) { answers.push(entry); continue }
      let outcome: Outcome = 'done'
      let { why, step } = splitReason(entry.reason)
      if (isAsking(entry)) {
        const question = asked.get(entry.seq)
        if (question === undefined && isAskedAgain(entry)) continue
        const answerAt = answers.findLastIndex(answer => isSame(answer, entry))
        // The questions are kept for a month, the log for good.
        const [answer] = answerAt === -1 ? [] : answers.splice(answerAt, 1)
        if (question !== undefined) {
          why = question.reason
          step = question.detail.slice(0, 1000)
        }
        outcome = question !== undefined && waiting.has(question.code) ? 'waiting' : answer === undefined ? 'unanswered' : answer.decision === 'approval-deny' ? 'no' : 'yes'
      } else if (entry.decision === 'deny') outcome = 'blocked'
      else if (entry.decision === 'rate-limit') { outcome = 'blocked'; why = 'Too many steps in a short time.' }
      else if (entry.decision === 'camel-taint') { outcome = 'warning'; why = 'Something in it looked like an attempt to give her orders.' }
      else {
        if (entry.reason === 'trust-lease') outcome = 'trusted'
        else if (entry.decision !== 'allow') continue
        why = ''
      }
      steps.push({ id: entry.seq, at: entry.timestamp, tool: entry.toolName, outcome, why, step, chat: chats.get(entry.sessionId) ?? '', chatId: entry.sessionId })
    }
    return steps
  }

  const post = (path: string, run: (body: JsonBody) => object): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 16_384))) },
  })

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/log', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, () => {
          const chats = names()
          const { ok, count } = sentinel().verifyAuditChain()
          return {
            steps: readSteps(chats),
            chain: { ok, count },
            allowed: sentinel().activeTrustLeases().map(({ sessionId, toolName, expiresAt }) => ({ tool: toolName, until: expiresAt, chat: chats.get(sessionId) ?? '', chatId: sessionId })),
            outside: sentinel().taintStatus().map(({ sessionId, sourceTool, suspicious, taintedAt }) => ({ chatId: sessionId, chat: chats.get(sessionId) ?? '', tool: sourceTool, suspicious, at: taintedAt })),
          }
        })
      },
    }),
    /** From now on she asks for this step again. */
    post('/api/log/ask-again', (body) => {
      const lease = sentinel().activeTrustLeases().find(item => item.sessionId === body.chatId && item.toolName === body.tool)
      if (lease === undefined) return {}
      // The shield gives out the permissions themselves, so one that is over is over at once.
      Object.assign(lease, { expiresAt: 0 })
      sentinel().recordAudit({ sessionId: lease.sessionId, toolName: lease.toolName, decision: 'trust-ended', actor: 'owner', reason: 'The owner wants to be asked again.' })
      return {}
    }),
    /** The owner looked at what came from outside, and it is fine. */
    post('/api/log/clear', (body) => {
      const id = text(body.chatId)
      if (id === '') throw new RequestError('Which chat?')
      const cleared = sentinel().clearTaint(id)
      if (cleared) sentinel().recordAudit({ sessionId: id, toolName: 'outside_text', decision: 'mark-cleared', actor: 'owner', reason: 'The owner says that the text from outside is fine.' })
      return { cleared }
    }),
  ]
}
