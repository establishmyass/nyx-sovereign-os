/**
 * A single, owner-initiated inbox review. Only the fixed instructions may become a skill, plan or helper.
 * @module @nyx-os/web/mail-template
 */
import { createHash, randomUUID } from 'node:crypto'
import { computeNextCronRunMs, workFor, type NyxAgentService } from '@nyx-os/agent'
import type { FoundMail, NyxForgeService } from '@nyx-os/forge'
import type { NyxKernel, ToolRegistry } from '@nyx-os/kernel'
import type { NyxRouterService } from '@nyx-os/router'
import { RequestError, text, type JsonBody } from './json-route.ts'
import { dayCost } from './model-choice.ts'
import { SKILL_PICKS, takeSkill } from './ready-made.ts'

const WEEKDAYS = '0 8 * * 1-5'
const READ_ONLY = ['mail_search']
const CHANGED = 'The preview has changed or expired. Review the mailboxes and try again.'
const INCOMPLETE = 'Could not check every mailbox. Check the connections and try again.'
const TITLE = 'Weekday inbox review'
const HELPER = 'Inbox reviewer'

/** A short-lived receipt binds each separate choice to a successful trial, without keeping any mail. */
export function mailTemplate(kernel: NyxKernel) {
  const trials = new Map<string, { scope: string, expires: number, used: Set<string> }>()
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  function preview() {
    const mailboxes = kernel.require<NyxForgeService>('forge').accounts.list().filter(item => item.hasMail).map(({ address, id }) => ({ address, id }))
    const timezone = agent().ownerTimeZone()
    const route = kernel.require<NyxRouterService>('router').resolveRolePlan('coordinator').primaryRoute
    const nextRunAt = computeNextCronRunMs(WEEKDAYS, timezone)
    const scope = createHash('sha256').update(JSON.stringify([mailboxes, timezone, route, nextRunAt])).digest('hex')
    return {
      scope, mailboxes: mailboxes.map(item => item.address), timezone, nextRunAt,
      // dayCost models about twenty tasks. This is a reference price, never a spending limit.
      exampleUsd: dayCost(route) / 20,
      saved: agent().listSkills().some(skill => skill.name === SKILL_PICKS.find(item => item.id === 'mail')?.name),
      scheduled: agent().listScheduledTasks().some(item => item.title === TITLE),
      delegated: agent().listTeammates().some(item => item.name === HELPER),
    }
  }

  async function tryOnce(body: JsonBody) {
    const { scope, mailboxes } = preview()
    if (body.scope !== scope || mailboxes.length === 0) throw new RequestError(CHANGED, 409)
    // Run through the same ability switch, policy, redaction and audit as a regular search. No model call.
    const result = await kernel.require<ToolRegistry>('tools').invoke('mail_search', { unread: true, folder: 'inbox', limit: 10 }, {
      actor: 'owner', sessionId: `preview:inbox:${randomUUID()}`, allowedTools: new Set(READ_ONLY),
    })
    if (!result.ok) throw new RequestError(INCOMPLETE)
    if (preview().scope !== scope) throw new RequestError(CHANGED, 409)
    // The shield may wrap the redacted JSON as outside text.
    let found: { mails: FoundMail[], problems?: unknown[] }
    try {
      found = JSON.parse(result.output.slice(result.output.indexOf('{'), result.output.lastIndexOf('}') + 1)) as typeof found
    } catch {
      throw new RequestError(INCOMPLETE)
    }
    if (!Array.isArray(found?.mails) || found.problems?.length) throw new RequestError(INCOMPLETE)
    const messages = found.mails.slice(0, 10).map(({ from, subject, when, starts }) => ({
      from, subject, when, possibleReply: /[?？]|请|回复|确认|\b(please|confirm|reply|respond|RSVP)\b/i.test(`${subject} ${starts}`),
    })).sort((a, b) => Number(b.possibleReply) - Number(a.possibleReply))
    const receipt = randomUUID()
    const now = Date.now()
    for (const [id, trial] of trials) if (trial.expires <= now || trials.size >= 32) trials.delete(id)
    trials.set(receipt, { scope, expires: now + 15 * 60_000, used: new Set() })
    return { messages, receipt }
  }

  function reuse(body: JsonBody): { id: string } {
    const trial = trials.get(text(body.receipt))
    const action = text(body.action)
    const now = preview()
    if (trial === undefined || trial.expires <= Date.now() || trial.scope !== now.scope || trial.used.has(action)) throw new RequestError(CHANGED, 409)
    const pick = SKILL_PICKS.find(item => item.id === 'mail')
    if (pick === undefined) throw new RequestError(CHANGED, 409)
    let id: string
    if (action === 'skill' && !now.saved) {
      id = takeSkill(agent(), pick)
    } else if (action === 'plan' && !now.scheduled) {
      const sessionId = `app-plan-${randomUUID()}`
      id = agent().scheduleTask({ sessionId, title: TITLE, prompt: pick.steps, scheduleKind: 'cron', cronExpr: WEEKDAYS, timezone: now.timezone, allowedTools: READ_ONLY }).id
      agent().openChat(sessionId, TITLE)
    } else if (action === 'helper' && !now.delegated) {
      const budget = Number(body.budget)
      if (!Number.isFinite(budget) || budget <= 0) throw new RequestError('Choose a daily limit above zero.')
      id = agent().upsertTeammate({ name: HELPER, role: workFor('usual'), personaPrompt: pick.steps, dailyBudgetUsd: budget, allowedTools: READ_ONLY }).id
    } else throw new RequestError(CHANGED, 409)
    trial.used.add(action)
    return { id }
  }

  return { preview, tryOnce, reuse }
}
