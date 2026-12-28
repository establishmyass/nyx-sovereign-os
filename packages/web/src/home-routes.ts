/**
 * What the first screen and the menu show, and bringing memories along from elsewhere.
 * @module @nyx-os/web/home-routes
 */

import { extractDocumentText, isBinaryDocument, type NyxAgentService, type NyxGoalsService, type RunRecord, type SessionRecord } from '@nyx-os/agent'
import type { NyxForgeService } from '@nyx-os/forge'
import type { Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import type { NyxMemoryService } from '@nyx-os/memory'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { lookOf } from './crew-routes.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { currentWork } from './now.ts'
import { OWNER } from './version-routes.ts'

/** A document of 6 MB, as text. */
const MAX_DOCUMENT_BYTES = 8_650_752
const MAX_LINES = 300

const PAGE = 80
const helperOf = (id: string): string => /^app-with-(.+)--[^-]+$/.exec(id)?.[1] ?? ''
const botSession = (id: string): string => id ? `app-with-${id}--main` : 'app-main'
const isHidden = (content: string): boolean => content.trim() === '' || content.trim() === 'NOTHING_TO_TELL' || content.startsWith('[Scheduled Task')

/** Read a document into her memory, in pieces that she can find again. */
function rememberDocument(memory: NyxMemoryService, payload: JsonBody): object {
  const filename = text(payload.filename) || 'document.txt'
  const mimeType = text(payload.mimeType) || 'application/octet-stream'
  if (typeof payload.dataBase64 !== 'string' || payload.dataBase64 === '') throw new RequestError('dataBase64 is required.')
  const bytes = Buffer.from(payload.dataBase64, 'base64')
  if (bytes.byteLength > 6_291_456) throw new RequestError('This file exceeds 6 MB. Nothing was saved (0%).')
  const isDocument = isBinaryDocument(filename, bytes.subarray(0, 8)) || isBinaryDocument(mimeType)
  const { text: read, kind } = isDocument ? extractDocumentText(bytes, filename) : { text: bytes.toString('utf8'), kind: 'text' }
  const replaceId = text(payload.replaceId)
  return { filename, documentKind: kind, ...memory.importDocument({
    filename, text: read, preview: payload.preview === true, allowSharedReplacement: payload.allowSharedReplacement === true, ...(replaceId === '' ? {} : { replaceId }),
  }, OWNER) }
}

export function registerHomeRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const memory = (): NyxMemoryService => kernel.require<NyxMemoryService>('memory')
  const post = (path: string, run: (body: JsonBody) => object | Promise<object>, maxBytes: number): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => {
      await sendJson(res, async () => {
        const body = await readJson(req, maxBytes)
        try {
          return await run(body)
        } catch (error) {
          throw error instanceof RequestError ? error : new RequestError(error instanceof Error ? error.message : String(error))
        }
      })
    },
  })

  /** The last words of a chat, for the line under its name. */
  const showChat = (session: Pick<SessionRecord, 'id' | 'title' | 'updatedAt'>, open: readonly RunRecord[]) => {
    const last = agent().listMessages(session.id, 12).filter(message => (message.role === 'user' || message.role === 'assistant') && !isHidden(message.content)).at(-1)
    return {
      id: session.id,
      title: session.title,
      updatedAt: session.updatedAt,
      words: (last?.content.split('\n\n[Attached Document: ')[0] ?? '').slice(0, 240),
      isMine: last?.role === 'user',
      isBusy: open.some(run => run.sessionId === session.id),
      isWaiting: open.some(run => run.sessionId === session.id && run.status === 'waiting'),
      helper: helperOf(session.id),
    }
  }

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/home', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, () => {
          const open = agent().listRuns({ open: true })
          const helpers = agent().listTeammates()
          const recent = [...agent().ownerChats({ limit: PAGE + 1 })]
          const visible = recent.slice(0, PAGE)
          // Resolve inactive bots by primary key. Never scan old messages on a home refresh.
          if (recent.length > PAGE) {
            const shown = new Set(visible.map(item => item.id))
            const ids = ['app-main', ...helpers.map(({ id }) => botSession(id))].filter(id => !shown.has(id))
            visible.push(...agent().ownerChats({ ids }))
          }
          return {
            chats: visible.map(session => showChat(session, open)),
            ...(recent.length > PAGE ? { hasOlder: true } : {}),
            helpers: helpers.map(({ id, name, personaPrompt }) => ({ id, name, job: personaPrompt, look: lookOf(memory(), id) })),
            now: currentWork(agent(), kernel.get<NyxGoalsService>('goals'), open),
            waiting: (kernel.get<NyxSentinelService>('sentinel')?.pendingApprovals().length ?? 0) + (kernel.get<NyxForgeService>('forge')?.listDrafts('pending').length ?? 0)
              + (kernel.get<NyxGoalsService>('goals')?.list().filter(goal => goal.status === 'asking').length ?? 0),
          }
        })
      },
    }),
    // History and search are explicit requests. Search terms stay out of URLs and the offline cache.
    post('/api/home/history', body => {
      const query = text(body.query).slice(0, 240)
      const title = query.toLowerCase()
      const scope = typeof body.bot === 'string' ? body.bot : undefined
      const id = text(body.id)
      const offset = typeof body.offset === 'number' && Number.isSafeInteger(body.offset) && body.offset > 0 ? body.offset : 0
      const names = new Map(agent().listTeammates().map(bot => [bot.id, bot.name.toLowerCase()]))
      const hits = new Map(query ? agent().searchSessions(query, 50).map(hit => [hit.sessionId, hit.snippet]) : [])
      // Join hits to private headings before returning any text, including a direct lookup by ID.
      const headings = []
      let skipped = 0
      for (const item of agent().ownerChats(id ? { ids: [id] } : {})) {
        const bot = helperOf(item.id)
        if (scope !== undefined && (names.has(bot) ? bot : '') !== scope) continue
        if (scope !== undefined && item.id === botSession(bot) && (!bot || names.has(bot))) continue
        if (query && !hits.has(item.id) && !item.title.toLowerCase().includes(title) && !names.get(bot)?.includes(title)) continue
        if (skipped++ < offset) continue
        headings.push(item)
        if (headings.length > PAGE) break
      }
      const open = agent().listRuns({ open: true })
      const chats = headings.slice(0, PAGE).map(item => {
        const chat = showChat(item, open)
        const snippet = hits.get(item.id)
        return snippet && !isHidden(snippet) ? { ...chat, words: snippet.replace(/[«»]|<\/?b>/g, '').slice(0, 240), isMine: false } : chat
      })
      return { chats, more: headings.length > PAGE }
    }, 4096),
    // The owner looked at every line and kept the ones that are true, so they count as the owner's own words.
    post('/api/memories/import', (body) => {
      const lines = Array.isArray(body.lines) ? [...new Set(body.lines.map(line => text(line)).filter(line => line !== ''))] : []
      if (lines.length === 0) throw new RequestError('Choose at least one thing.')
      if (lines.length > MAX_LINES) throw new RequestError(`At most ${MAX_LINES} things at a time.`)
      if (lines.some(line => line.length > 2000)) throw new RequestError('Each line can have up to 2,000 characters. Nothing was saved (0%).')
      return { count: memory().importFacts(lines, OWNER) }
    }, 1_048_576),
    post('/api/memories/document', body => rememberDocument(memory(), body), MAX_DOCUMENT_BYTES),
  ]
}
