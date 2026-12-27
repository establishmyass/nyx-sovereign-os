/**
 * Her memory as a tree of files, its history, and the service that the owner may choose for searching by meaning.
 * @module @nyx-os/web/memory-routes
 */

import type { NyxAgentService } from '@nyx-os/agent'
import type { CredentialsVault, Disposer, NyxHttpServer, NyxKernel, SettingsStore } from '@nyx-os/kernel'
import { MAIN_BOT, byFolder, membersOf, type MemoryItem, type MemoryScope, type NyxMemoryService } from '@nyx-os/memory'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { OWNER } from './version-routes.ts'

const STEPS_AT_ONCE = 20
const ITEMS_IN_A_STEP = 12
const MOST_IN_A_FOLDER = 300
const FIRST_IN_A_FOLDER = 5
/** The setting with the service that she may search her memory with. Nobody has it without choosing. */
export const MEANING_SETTING = 'memoryMeaning'

/** Whom something is for, when it isn't for everybody, by the names that the owner knows. */
export function namesOf(kernel: NyxKernel, scope: MemoryScope): string[] {
  const helpers = kernel.get<NyxAgentService>('agent')?.listTeammates() ?? []
  return membersOf(scope).map(id => id === MAIN_BOT ? kernel.require<NyxMemoryService>('memory').getPersona().agentName : helpers.find(helper => helper.id === id)?.name ?? id)
}

export function registerMemoryRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const memory = (): NyxMemoryService => kernel.require<NyxMemoryService>('memory')
  const settings = (): SettingsStore => kernel.require<SettingsStore>('settings')
  const answer = async (work: () => object | Promise<object>): Promise<object> => {
    try { return await work() } catch (error) { throw error instanceof RequestError ? error : new RequestError(error instanceof Error ? error.message : String(error)) }
  }
  const get = (path: string, look: (url: URL) => object | Promise<object>): Disposer => http.register({ kind: 'exact', method: 'GET', path, auth: 'required', handler: async (_req, res, url) => { await sendJson(res, () => answer(() => look(url))) } })
  const post = (path: string, run: (body: JsonBody) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => { const body = await readJson(req, 8192); return answer(() => run(body)) }) },
  })

  /** The rules have a place of their own on the page, and what was replaced stands with what took its place. */
  const shown = (): MemoryItem[] => memory().items().filter(({ folder }) => !/(?:^|\/)(?:rules(?:\/.*)?|earlier)$/.test(folder))
  const showItem = ({ id, line, address }: MemoryItem): object => ({ id, line, address, memory: memory().read(id) })
  const meaning = (): object => {
    const { service = '', url = '', model = '' } = (settings().get(MEANING_SETTING) ?? {}) as { service?: string, url?: string, model?: string }
    return { service, url, model, hasOpenAi: kernel.get<CredentialsVault>('vault')?.has('OPENAI_API_KEY') === true }
  }

  return [
    get('/api/memory/tree', () => {
      const folders = [...byFolder(shown())].map(([folder, items]) => ({ folder, kind: folder.replace(/^(?:bots|teams)\/[^/]+\//, ''), onlyFor: namesOf(kernel, items[0]?.scope ?? 'shared'), count: items.length, items: items.slice(0, FIRST_IN_A_FOLDER).map(showItem) }))
        // What everybody knows comes first.
        .sort((a, b) => a.onlyFor.length - b.onlyFor.length)
      return {
        folders,
        files: memory().about(),
        meaning: meaning(),
        family: [{ id: MAIN_BOT, name: memory().getPersona().agentName }, ...(kernel.get<NyxAgentService>('agent')?.listTeammates() ?? []).map(({ id, name }) => ({ id, name }))],
      }
    }),
    get('/api/memory/folder', (url) => {
      const items = shown().filter(({ folder }) => folder === url.searchParams.get('at'))
      return { count: items.length, items: items.slice(0, MOST_IN_A_FOLDER).map(showItem) }
    }),
    // A promise or a relation. A memory and a rule have ways of their own.
    post('/api/memory/let-go', body => ({ forgotten: memory().letGo(text(body.id), OWNER) })),

    get('/api/memory/steps', async (url) => {
      const skip = Math.max(0, Math.trunc(Number(url.searchParams.get('skip') ?? 0)) || 0)
      const steps = await memory().steps(skip, STEPS_AT_ONCE + 1)
      const { hasHistory, why } = memory().about()
      return { hasHistory, why, hasMore: steps.length > STEPS_AT_ONCE, steps: steps.slice(0, STEPS_AT_ONCE).map(({ items, ...step }) => ({ ...step, count: items.length, items: items.slice(0, ITEMS_IN_A_STEP) })) }
    }),
    post('/api/memory/back', async body => ({ count: await memory().goBack(text(body.commit), body.all === true, OWNER) })),
    post('/api/memory/read-again', () => ({ count: memory().rebuild(), problems: memory().about().problems })),

    post('/api/memory/meaning', async (body) => {
      const before = settings().get(MEANING_SETTING)
      const service = text(body.service)
      const url = text(body.url)
      if (service === 'own' && (!/^https?:\/\/[^\s/]+/i.test(url) || !URL.canParse(url))) throw new RequestError('Write the address of your server like http://192.168.1.20:11434/v1.')
      if (service === 'own' && text(body.model) === '') throw new RequestError('Write the name of the model on your server, such as nomic-embed-text.')
      if (service === 'openai' && kernel.get<CredentialsVault>('vault')?.has('OPENAI_API_KEY') !== true) throw new RequestError('Save a key for OpenAI first, under Settings, Saved keys.')
      settings().set(MEANING_SETTING, service === 'openai' ? { service } : service === 'own' ? { service, url, model: text(body.model) } : null)
      try {
        await memory().tryMeaning()
      } catch (error) {
        settings().set(MEANING_SETTING, before ?? null)
        throw error
      }
      memory().chooseMeaning()
      return { meaning: meaning() }
    }),
  ]
}
