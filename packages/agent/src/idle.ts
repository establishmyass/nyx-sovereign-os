/**
 * What she does while nobody needs her: she tidies her memory, and once a day she looks back at what the owner's words
 * teach her.
 * @module @nyx-os/agent/idle
 */

import { helperOfChat, isOwnerActor } from '@nyx-os/kernel'
import { canSee, MAIN_BOT, isCleanStyleLesson } from '@nyx-os/memory'
import { MemoryView } from './turn/remembered.ts'
import type { LiveRuns } from './live-runs.ts'
import { LOOK_BACK_PROMPT, SKILL_PROMPT, holdsQuote, readLookBack, readSkill, renderLookBack, renderWork, type FinishedWork, type LookBackInput } from './learning.ts'
import { ownerTime } from './owner-time.ts'
import type { AgentParts } from './parts.ts'

const DAY_MS = 86_400_000
const ONCE_A_DAY_MS = 20 * 3_600_000
const BETWEEN_LOOKS_MS = 600_000
/** Who proposed a skill that nobody asked for. */
const BY_HERSELF = 'look-back'
/** She offers a skill by herself this seldom, and later after a no. */
const QUIET_MS = { afterOffer: 7 * DAY_MS, afterNo: 30 * DAY_MS } as const
/** A shorter piece of work has no way of doing it that would be worth keeping. */
const LONG_WORK = 8

export class IdleWork {
  private readonly parts: AgentParts
  private readonly live: LiveRuns
  private nextLook = 0

  constructor(parts: AgentParts, live: LiveRuns) {
    this.parts = parts
    this.live = live
  }

  async look(now: number = Date.now()): Promise<void> {
    if (now < this.nextLook || this.live.count > 0) return
    this.nextLook = now + BETWEEN_LOOKS_MS
    const { memory, settings } = this.parts
    if (memory === undefined || settings === undefined) return
    if (now - Number(settings.get('memoryTidiedAt') ?? 0) > ONCE_A_DAY_MS) {
      settings.set('memoryTidiedAt', now)
      memory.tidy(now)
      this.parts.skills.tidy(now)
    }
    await this.lookBack(now)
  }

  /**
   * Read what the owner wrote since the last time, and keep what she should do differently. It is one question to the
   * same model that answers them, and none on a day without at least a few messages.
   */
  async lookBack(now: number, { isAsked = false }: { readonly isAsked?: boolean } = {}): Promise<number> {
    const { kernel, llm, mail, memory, sentinel, settings, store } = this.parts
    if (memory === undefined) return 0
    const last = settings?.get('lookedBack') as { readonly at?: number, readonly upTo?: number } | undefined
    const messages = store.listOwnerMessages({ after: last?.upTo ?? 0, limit: 60 })
    const newest = messages.at(-1)
    if (newest === undefined) return 0
    if (!isAsked) {
      const isTime = now - (last?.at ?? 0) > ONCE_A_DAY_MS && now - newest.at > 3_600_000 && messages.length >= 4
      if (settings?.get('looksBack') === false || !isTime || await isKeyMissing(this.parts)) return 0
    }
    settings?.set('lookedBack', { at: now, upTo: newest.id })
    const since = Math.min(last?.at ?? now - 14 * DAY_MS, now - DAY_MS)
    // Old plans can lack an owner. Avoid sending their contents to a model, even
    // when they appear in a primary chat that might also contain @mentions.
    const plans = store.listScheduledTasks().filter(plan => plan.enabled && !plan.helperId && !helperOfChat(plan.sessionId))
    const input: LookBackInput = {
      messages,
      earlier: store.listOwnerMessages({ before: messages[0]?.id ?? 0, limit: 80 }).filter(message => now - message.at < 30 * DAY_MS),
      // The words of a step can come from a mail or a page. Then they teach nothing.
      refused: [
        ...(sentinel?.recentApprovals(200) ?? []).filter(item => item.status === 'denied' && item.decidedAt > since && store.hasOwnerRun(item.sessionId, item.runId) && !sentinel?.hasOutsideText(item.sessionId)).map(item => `${item.toolName}: ${item.detail}`),
        ...(mail?.listDrafts?.('rejected', '') ?? []).filter(item => item.bot === '' && (item.decidedAt ?? 0) > since).map(item => `Draft: ${item.title}`),
      ].map(line => line.replace(/\s+/g, ' ').slice(0, 200)).slice(0, 20),
      learned: memory.learned.list().filter(item => memory.learned.active(item) && canSee(item.scope, MAIN_BOT)),
      plans: [],
      showTime: at => ownerTime(at, this.parts.ownerTimeZone()),
    }
    const { text } = await llm.complete({
      ...this.parts.routeFor('coordinator'),
      systemPrompt: LOOK_BACK_PROMPT,
      messages: [{ role: 'user', content: renderLookBack(input) }],
      maxTokens: 2000,
      purpose: 'auxiliary',
    })
    const kept = readLookBack(text, input)
      .filter(item => item.kind !== 'offer' || !plans.some(plan => (item.quote ?? '').split(' / ').some(quote => holdsQuote(plan.title, quote) || holdsQuote(plan.prompt, quote))))
      .filter(item => {
        // A verbatim quote proves provenance, not that the owner agrees with a
        // model's interpretation. Derived rules go through an owner-armed trial.
        if (item.kind === 'offer') return memory.learned.keep(item).outcome !== 'taken-back'
        if (!item.sessionId || !item.fits || !isCleanStyleLesson(item.rule, item.fits)
          || sentinel?.hasOutsideText(item.sessionId)) return false
        const before = memory.learned.list(-1)
        const lesson = memory.learned.propose(item)
        return !before.some(previous => previous.id === lesson.id)
      })
    if (kept.length > 0) kernel.emit('agent:learned', { count: kept.length })
    return kept.length + await this.offerSkill(since, now)
  }

  /** Ask in a question of its own whether one of her longer jobs is worth a skill. What comes out waits for the owner. */
  private async offerSkill(since: number, now: number): Promise<number> {
    const { kernel, llm, skills } = this.parts
    const work = this.finishedWork(since, now)
    if (work.length === 0) return 0
    const { text } = await llm.complete({
      ...this.parts.routeFor('coordinator'),
      systemPrompt: SKILL_PROMPT,
      messages: [{ role: 'user', content: renderWork(work, skills.listSkills().map(({ name, description }) => `${name}: ${description.slice(0, 160)}`)) }],
      maxTokens: 3000,
      purpose: 'auxiliary',
    })
    const skill = readSkill(text, work)
    if (skill === undefined || !skills.mayOffer(BY_HERSELF, skill.from, skill.name)) return 0
    skills.propose({ ...skill, actor: BY_HERSELF, reason: skill.from })
    kernel.emit('agent:learned', { count: 1 })
    return 1
  }

  /** The longest pieces of work since the last time, with their steps. None while the owner should be left in peace. */
  private finishedWork(since: number, now: number): FinishedWork[] {
    const { runs, skills, store } = this.parts
    const last = skills.lastOffer(BY_HERSELF)
    if (now - last.at < QUIET_MS.afterOffer || now - last.refusedAt < QUIET_MS.afterNo) return []
    const view = new MemoryView(this.parts.memory, MAIN_BOT)
    return runs.list({ limit: 200 })
      .filter(run => run.status === 'done' && run.createdAt > since && run.toolCalls >= LONG_WORK && run.parentId === '' && helperOfChat(run.sessionId) === undefined && isOwnerActor(run.actor))
      .filter(run => store.hasOwnerRun(run.sessionId, run.id) && skills.mayOffer(BY_HERSELF, run.title.replace(/\s+/g, ' ').slice(0, 200)))
      .sort((a, b) => b.toolCalls - a.toolCalls).slice(0, 3)
      .map(({ id, title, sessionId }) => ({
        title: title.replace(/\s+/g, ' ').slice(0, 200),
        steps: store.ownerSteps(sessionId, id).filter(message => view.mayRead(message)).flatMap(message => message.toolCalls)
          .filter(call => call.name !== 'tool_search').slice(0, 30).map(call => `${call.name} ${JSON.stringify(call.arguments).slice(0, 160)}`),
      })).filter(job => job.steps.length > 0)
  }
}

/** Whether she can't answer yet, because no model has a key. */
export async function isKeyMissing(parts: AgentParts): Promise<boolean> {
  const { route, fallbackRoute } = parts.routeFor('coordinator')
  return await parts.llm.missingKey(route) !== undefined && (fallbackRoute === undefined || await parts.llm.missingKey(fallbackRoute) !== undefined)
}
