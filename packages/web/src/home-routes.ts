/**
 * What the first screen and the menu show, and bringing memories along from elsewhere.
 * @module @nyx-os/web/home-routes
 */

import { extractDocumentText, isBinaryDocument, type NyxAgentService, type NyxGoalsService, type RunRecord, type SessionRecord } from '@nyx-os/agent'
import type { NyxChannelsService } from '@nyx-os/channels'
import type { NyxForgeService } from '@nyx-os/forge'
import type { CredentialsVault, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import type { NyxMemoryService } from '@nyx-os/memory'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { lookOf } from './crew-routes.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { currentWork } from './now.ts'
import { OWNER } from './version-routes.ts'

/** A document of 6 MB, as text. */
const MAX_DOCUMENT_BYTES = 8_650_752
const MAX_LINES = 300

/** Conversations that belong to her own jobs don't stand among the chats. */
const isChat = (session: SessionRecord): boolean => session.audience === 'private' && !/^(?:mission|goal|event|a2a|tm|grp|job):|:sub:/.test(session.id)
const isHidden = (content: string): boolean => content.trim() === '' || content.trim() === 'NOTHING_TO_TELL' || content.startsWith('[Scheduled Task')

/** Read a document into her memory, in pieces that she can find again. */
function rememberDocument(memory: NyxMemoryService, payload: JsonBody): { filename: string, documentKind: string, chars: number, chunksStored: number } {
  const filename = text(payload.filename) || 'document.txt'
  const mimeType = text(payload.mimeType) || 'application/octet-stream'
  if (typeof payload.dataBase64 !== 'string' || payload.dataBase64 === '') throw new RequestError('dataBase64 is required.')
  const bytes = Buffer.from(payload.dataBase64, 'base64')
  if (bytes.byteLength > 6_291_456) throw new RequestError('Document exceeds 6 MB limit.')
  const isDocument = isBinaryDocument(filename, bytes.subarray(0, 8)) || isBinaryDocument(mimeType)
  const { text: read, kind } = isDocument ? extractDocumentText(bytes, filename) : { text: bytes.toString('utf8'), kind: 'text' }
  const clean = read.trim()
  if (clean === '') throw new RequestError(`No readable text extracted from ${filename}.`)
  const chunks: string[] = []
  for (let i = 0; i < clean.length && chunks.length < 12; i += 1500) chunks.push(clean.slice(i, i + 1500))
  const slug = filename.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 48)
  chunks.forEach((chunk, i) => {
    memory.remember({ key: `kb:${slug}:${i + 1}`, category: 'knowledge', content: `[KB ${filename} #${i + 1}/${chunks.length}]\n${chunk}`, pinned: false, source: 'kb-ingest' }, OWNER)
  })
  return { filename, documentKind: kind, chars: clean.length, chunksStored: chunks.length }
}

/** The chat apps that connect with a token alone, without an address on the internet. */
const CHAT_APPS: Readonly<Record<string, { token: string, accounts: string }>> = {
  telegram: { token: 'TELEGRAM_BOT_TOKEN', accounts: 'TELEGRAM_ALLOWED_USER_IDS' },
  discord: { token: 'DISCORD_BOT_TOKEN', accounts: 'DISCORD_ALLOWED_USER_IDS' },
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
  const showChat = (session: SessionRecord, open: readonly RunRecord[]): object => {
    const last = agent().listMessages(session.id, 12).filter(message => (message.role === 'user' || message.role === 'assistant') && !isHidden(message.content)).at(-1)
    return {
      id: session.id,
      title: session.title,
      updatedAt: session.updatedAt,
      words: (last?.content.split('\n\n[Attached Document: ')[0] ?? '').slice(0, 240),
      isMine: last?.role === 'user',
      isBusy: open.some(run => run.sessionId === session.id),
      isWaiting: open.some(run => run.sessionId === session.id && run.status === 'waiting'),
      helper: /^app-with-(.+)--[^-]+$/.exec(session.id)?.[1] ?? '',
    }
  }

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/home', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, () => {
          const open = agent().listRuns({ open: true })
          return {
            chats: agent().listSessions(200).filter(isChat).slice(0, 80).map(session => showChat(session, open)),
            helpers: agent().listTeammates().map(({ id, name, personaPrompt }) => ({ id, name, job: personaPrompt, look: lookOf(memory(), id) })),
            now: currentWork(agent(), kernel.get<NyxGoalsService>('goals'), open),
            earlier: memory().getPersona().earlier?.label ?? '',
            waiting: (kernel.get<NyxSentinelService>('sentinel')?.pendingApprovals().length ?? 0) + (kernel.get<NyxForgeService>('forge')?.listDrafts('pending').length ?? 0)
              + (kernel.get<NyxGoalsService>('goals')?.list().filter(goal => goal.status === 'asking').length ?? 0),
          }
        })
      },
    }),
    // The owner looked at every line and kept the ones that are true, so they count as the owner's own words.
    post('/api/memories/import', (body) => {
      const lines = Array.isArray(body.lines) ? [...new Set(body.lines.map(line => text(line).slice(0, 2000)).filter(line => line !== ''))] : []
      if (lines.length === 0) throw new RequestError('Choose at least one thing.')
      if (lines.length > MAX_LINES) throw new RequestError(`At most ${MAX_LINES} things at a time.`)
      const known = new Set(memory().listRecent(1000).map(({ content }) => content.toLowerCase()))
      const fresh = lines.filter(line => !known.has(line.toLowerCase()))
      for (const content of fresh) memory().remember({ category: 'knowledge', content, pinned: false, source: 'app-import', trustTier: 'owner-verified' }, OWNER)
      return { count: fresh.length }
    }, 1_048_576),
    post('/api/memories/document', body => rememberDocument(memory(), body), MAX_DOCUMENT_BYTES),

    post('/api/nyx/chat-app', async (body) => {
      const channel = text(body.channel)
      const names = Object.hasOwn(CHAT_APPS, channel) ? CHAT_APPS[channel] : undefined
      if (names === undefined) throw new RequestError('This chat app is set up on the server.')
      const vault = kernel.require<CredentialsVault>('vault')
      if (body.remove === true) {
        vault.deleteSecret(names.token)
        if (vault.has(names.token)) throw new RequestError('This token is set on the server, so it can only be removed there.')
      } else {
        const token = text(body.token)
        const accounts = [...new Set(text(body.accounts).split(/[\s,]+/).filter(Boolean))]
        if (accounts.length === 0 || accounts.some(id => !/^\d{3,25}$/.test(id))) throw new RequestError('An ID has only digits. Put commas between more than one.')
        if (/\s/.test(token)) throw new RequestError('A token has no spaces in it. Copy it again.')
        if (channel === 'telegram' && token !== '' && !/^\d+:[\w-]{20,}$/.test(token)) throw new RequestError('That is not a token from @BotFather. It looks like 123456:ABC and is longer.')
        if (token === '' && !vault.has(names.token)) throw new RequestError('Paste the token first.')
        if (token !== '') vault.setSecret(names.token, token)
        vault.setSecret(names.accounts, accounts.join(','))
      }
      await kernel.require<NyxChannelsService>('channels').reconnect(channel === 'telegram' ? 'telegram' : 'discord')
      return {}
    }, 16_384),
  ]
}
