/**
 * What she learned about working with the owner, for them to read, change and take back, and what they decided about her.
 * @module @nyx-os/web/learned-routes
 */

import type { NyxAgentService } from '@nyx-os/agent'
import { helperOfChat, type Disposer, type NyxHttpServer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import { isCleanStyleLesson, privateTo, type LearnedRecord, type NyxMemoryService, type PersonaProfilePatch } from '@nyx-os/memory'
import type { NyxRouterService } from '@nyx-os/router'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { namesOf } from './memory-routes.ts'
import { OWNER } from './version-routes.ts'

export function registerLearnedRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const memory = (): NyxMemoryService => kernel.require<NyxMemoryService>('memory')
  const settings = (): SettingsStore => kernel.require<SettingsStore>('settings')
  const post = (path: string, run: (body: JsonBody) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => {
      await sendJson(res, async () => {
        const body = await readJson(req, 32_768)
        try {
          return await run(body)
        } catch (error) {
          throw error instanceof RequestError ? error : new RequestError(error instanceof Error ? error.message : String(error))
        }
      })
    },
  })
  /** The chat stays out when the owner deleted it. A rule for one helper says for whom. */
  const show = ({ sessionId, scope, trialChat: _chat, trialMessageId: _message, ...item }: LearnedRecord): object => {
    const revision = memory().learned.revision(item.id)
    const hasAnswer = item.trial === 'review' && memory().learned.trialAnswer(item.id, revision) !== undefined
    const suggestedExamples = item.trial && item.trial !== 'declined' ? memory().learned.suggestExamples(item.id) : undefined
    return { ...item, revision, onlyFor: namesOf(kernel, scope), ...(hasAnswer ? { hasAnswer } : {}),
      ...(suggestedExamples ? { suggestedExamples } : {}),
      ...(item.trial && item.trial !== 'declined' ? { cleanStyleEligible: isCleanStyleLesson(item.rule, item.fits) } : {}),
      chat: sessionId !== '' && agent().listMessages(sessionId, 1).length > 0 ? sessionId : '' }
  }
  const written = (body: JsonBody): string => {
    const rule = text(body.rule)
    if (rule === '') throw new RequestError('Enter the task for Nyx.')
    return rule
  }

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/learned', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, () => {
          const all = memory().learned.list()
          return {
            rules: all.filter(item => memory().learned.active(item) && item.kind === 'rule').map(show),
            review: all.filter(item => item.trial ? item.trial !== 'declined' : item.isOn && !memory().learned.active(item)).map(show),
            offers: all.filter(item => memory().learned.active(item) && item.kind === 'offer').map(show),
            takenBack: all.filter(item => !item.isOn && !item.trial).slice(0, 50).map(show),
            looksBack: settings().get('looksBack') !== false,
            autoPromoteCleanLessons: settings().get('autoPromoteCleanLessons') === true,
            // A skill that she would like to keep. The owner reads it where the skills are.
            skills: agent().listPendingSkillDiffs().filter(diff => diff.reason !== '').map(({ id, name, reason }) => ({ id, name, reason })),
          }
        })
      },
    }),
    post('/api/learned/save', (body) => {
      const id = text(body.id)
      const input = { rule: written(body), fits: text(body.fits), from: 'written' as const }
      const old = memory().learned.get(id)
      if (!old && id) throw new RequestError('This is gone.', 404)
      if (!old) return { item: show(memory().learned.keep({
        ...input, from: body.decision === true ? 'decision' : 'written', scope: body.share === true ? 'shared' : privateTo(),
      }, OWNER).record) }
      // Another wording of the same rule keeps the words that taught her.
      return { item: show(memory().learned.change(id, { ...input, from: old.from, quote: old.quote }, OWNER)) }
    }),
    post('/api/learned/answer', body => {
      if (!Number.isSafeInteger(body.revision) || Object.keys(body).some(key => key !== 'revision' && key !== 'id')) throw new RequestError('Review the latest version in Memory.')
      const proof = memory().learned.trialAnswer(text(body.id), Number(body.revision))
      if (!proof) throw new RequestError('This answer is gone.', 404)
      const row = agent().listMessages(proof.chat, 1, proof.message + 1)[0]
      if (row?.id !== proof.message || row.role !== 'assistant' || row.toolCalls.length || !row.content.trim()) throw new RequestError('This answer is gone.', 404)
      return { text: row.content.slice(0, 12000).toWellFormed(), truncated: row.content.length > 12000 }
    }),
    post('/api/learned/review', body => {
      const { action } = body
      const revision = Number(body.revision)
      const id = text(body.id)
      const [positive, negative] = [text(body.positive), text(body.negative)]
      if (action === 'evaluate') return memory().learned.evaluate(id, revision, positive, negative)
      if (action !== 'try' && action !== 'discard' && action !== 'keep' && action !== 'renew') throw new RequestError('Unknown action.')
      const item = memory().learned.review(id, revision, action, positive, negative)
      kernel.emit('agent:learned', { count: 1 })
      return { item: show(item) }
    }),
    post('/api/learned/switch', (body) => {
      if (!memory().learned.switch(text(body.id), body.on === true, OWNER)) throw new RequestError('This is gone.', 404)
      return {}
    }),
    // The owner says under an answer what she should do differently.
    post('/api/learned/correct', (body) => {
      const rule = written(body)
      const sessionId = text(body.sessionId)
      const answerId = body.messageId === undefined ? undefined : Number(body.messageId)
      if (answerId !== undefined && (!Number.isSafeInteger(answerId) || answerId < 1)) throw new RequestError('This answer is gone.', 404)
      const target = agent().correctionTarget(sessionId, answerId)
      if (answerId !== undefined && target === undefined) throw new RequestError('This answer is gone.', 404)
      const question = (target?.question.split('\n\n[Attached Document: ')[0] ?? '').replace(/\s+/g, ' ').trim()
      const about = body.always === true ? '' : (text(body.fits) || question).slice(0, 120).toWellFormed()
      if (body.always !== true && !about) throw new RequestError('What kind of task should this apply to?')
      const helper = target?.helper || helperOfChat(sessionId)
      const item = memory().learned.keep({ rule, from: 'corrected', quote: rule, fits: about, sessionId, scope: privateTo(helper) }, OWNER).record
      if (target?.newest === true) kernel.get<NyxRouterService>('router')?.noteVerdict(sessionId, 'corrected')
      return { item: show(item) }
    }),
    post('/api/learned/look-back', (body) => {
      settings().set('looksBack', body.on === true)
      return { looksBack: body.on === true }
    }),
    post('/api/learned/auto-promote', (body) => {
      settings().set('autoPromoteCleanLessons', body.on === true)
      return { autoPromoteCleanLessons: body.on === true }
    }),
    post('/api/nyx/her', (body) => {
      const now = memory().getPersona()
      const charter = typeof body.customCharter === 'string' ? body.customCharter.trim().slice(0, 4000) : now.customCharter
      if (typeof body.agentName === 'string' && text(body.agentName) === '') throw new RequestError('Enter a name.')
      const patch: PersonaProfilePatch = {
        ...(typeof body.agentName === 'string' ? { agentName: text(body.agentName).slice(0, 40) } : {}),
        ...(typeof body.ownerTitle === 'string' ? { ownerTitle: text(body.ownerTitle).slice(0, 40) } : {}),
        customCharter: charter,
      }
      return { persona: memory().updatePersona(patch) }
    }),
  ]
}
