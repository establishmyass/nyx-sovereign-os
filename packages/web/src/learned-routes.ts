/**
 * What she learned about working with the owner, for them to read, change and take back, and what they decided about her.
 * @module @nyx-os/web/learned-routes
 */

import type { NyxAgentService } from '@nyx-os/agent'
import type { Disposer, NyxHttpServer, NyxKernel, SettingsStore } from '@nyx-os/kernel'
import type { LearnedRecord, NyxMemoryService, PersonaProfilePatch } from '@nyx-os/memory'
import type { NyxRouterService } from '@nyx-os/router'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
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
  /** The chat stays out when the owner deleted it. */
  const show = ({ sessionId, ...item }: LearnedRecord): object => ({ ...item, chat: sessionId !== '' && agent().listMessages(sessionId, 1).length > 0 ? sessionId : '' })
  const written = (body: JsonBody): string => {
    const rule = text(body.rule)
    if (rule === '') throw new RequestError('Write what she should do.')
    return rule
  }

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/learned', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, () => {
          const all = memory().learned.list()
          return {
            rules: all.filter(item => item.isOn && item.kind === 'rule').map(show),
            offers: all.filter(item => item.isOn && item.kind === 'offer').map(show),
            takenBack: all.filter(item => !item.isOn).slice(0, 50).map(show),
            looksBack: settings().get('looksBack') !== false,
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
      if (old === undefined) return { item: show(memory().learned.keep(input, OWNER).record) }
      // Another wording of the same rule keeps the words that taught her.
      return { item: show(memory().learned.change(id, { ...input, from: old.from, quote: old.quote }, OWNER)) }
    }),
    post('/api/learned/switch', (body) => {
      if (!memory().learned.switch(text(body.id), body.on === true, OWNER)) throw new RequestError('This is gone.', 404)
      return {}
    }),
    // The owner says under an answer what she should do differently.
    post('/api/learned/correct', (body) => {
      const rule = written(body)
      const sessionId = text(body.sessionId)
      const asked = agent().listMessages(sessionId, 2, Number(body.messageId) || undefined).findLast(message => message.role === 'user')
      const about = body.always === true ? '' : (asked?.content.split('\n\n[Attached Document: ')[0] ?? '').replace(/\s+/g, ' ').trim().slice(0, 100)
      // Only the newest answer. An older one has its verdict already.
      const isNewest = !agent().listMessages(sessionId, 50).some(({ id, role }) => role === 'user' && id > (Number(body.messageId) || Infinity))
      if (isNewest) kernel.get<NyxRouterService>('router')?.noteVerdict(sessionId, 'corrected')
      return { item: show(memory().learned.keep({ rule, from: 'corrected', quote: rule, fits: about, sessionId }, OWNER).record) }
    }),
    post('/api/learned/look-back', (body) => {
      settings().set('looksBack', body.on === true)
      return { looksBack: body.on === true }
    }),
    post('/api/nyx/her', (body) => {
      const now = memory().getPersona()
      const charter = typeof body.customCharter === 'string' ? body.customCharter.trim().slice(0, 4000) : now.customCharter
      if (typeof body.agentName === 'string' && text(body.agentName) === '') throw new RequestError('She needs a name.')
      const patch: PersonaProfilePatch = {
        ...(typeof body.agentName === 'string' ? { agentName: text(body.agentName).slice(0, 40) } : {}),
        ...(typeof body.ownerTitle === 'string' ? { ownerTitle: text(body.ownerTitle).slice(0, 40) } : {}),
        customCharter: charter,
        // The question about an earlier character is answered. Bringing it back makes it words of the owner's own.
        ...(body.character === 'drop' || body.character === 'keep' ? { archetype: 'none' as const } : {}),
      }
      const kept = body.character === 'keep' && now.earlier !== undefined ? text(body.words).slice(0, 300) || now.earlier.words : ''
      return { persona: memory().updatePersona(kept === '' ? patch : { ...patch, customCharter: [kept, charter].filter(Boolean).join('\n') }) }
    }),
  ]
}
