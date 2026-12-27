/**
 * AI providers beyond the usual ones, addresses of the owner's own, and a model for each kind of work. What the owner
 * sets here is tried with a real question first, and what a provider refuses isn't kept.
 * @module @nyx-os/web/provider-routes
 */

import { randomBytes } from 'node:crypto'
import type { CredentialsVault, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { PROVIDER_PRESETS, findCatalogModel, findProviderPreset, splitRoute, type CatalogModelSpec, type CustomProviderRecord, type LlmProblemKind, type NyxLlmService, type ProviderPresetSpec, type ProviderProtocol } from '@nyx-os/llm'
import { DEFAULT_ROLE_ROUTES, EFFORTS, type ModelRoleId, type NyxRouterService, type WorkKind } from '@nyx-os/router'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { CHOICE_IDS, PROVIDER_TIERS, WORKING_ROLES, everyPair, providerName, routeForChoice, settleOldRoutes } from './model-choice.ts'

/** The kinds of work that can have a model of their own. */
const WORK: readonly (readonly [ModelRoleId, string])[] = [
  ['coordinator', 'Talking with you'],
  ['companion', 'Helpers'],
  ['architect', 'Hard thinking'],
  ['coder', 'Goals'],
  ['vision-gui', 'Looking at pictures'],
  ['heartbeat-daemon', 'Plans and background work'],
]
/** What the owner reads about her last pieces of work. */
const KINDS: Readonly<Record<WorkKind, string>> = { chat: 'Talking with you', helper: 'Helpers', goal: 'Goals', check: 'Second look at a goal', repair: 'Goals, after a try that fell short', plan: 'Plans', notes: 'Her notes', picture: 'Looking at pictures' }
/** Helpers from before still have the work called research. It goes along with the hard thinking. */
const WITH: Partial<Readonly<Record<ModelRoleId, readonly ModelRoleId[]>>> = { architect: ['architect', 'researcher'] }
/** With these, the key or the address is wrong. An empty account or a busy hour says nothing against them. */
const REFUSED: ReadonlySet<LlmProblemKind> = new Set(['no-key', 'refused-key', 'not-allowed'])
const NO_CHAT = /embed|whisper|tts|rerank|moderation|image|audio|speech/i
const ownId = (id: string): string => `${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`

const cheapest = (models: readonly CatalogModelSpec[]): string | undefined => {
  const price = (model: CatalogModelSpec): number => model.inputPerMillion + model.outputPerMillion
  return ([...models].filter(model => price(model) > 0).sort((a, b) => price(a) - price(b))[0] ?? models[0])?.id
}

export function registerProviderRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const vault = (): CredentialsVault => kernel.require<CredentialsVault>('vault')
  const llm = (): NyxLlmService => kernel.require<NyxLlmService>('llm')
  const router = (): NyxRouterService => kernel.require<NyxRouterService>('router')

  const nameOf = (provider: string): string => providerName(router(), provider)
  const modelName = (route: string): string => {
    const { provider, model } = splitRoute(route)
    return llm().toldAbout(route)?.name ?? findCatalogModel(provider, model)?.name ?? model
  }

  /** What does a kind of work when the owner chose nothing for it: the choice that most of the others follow. */
  const usualRoute = (role: ModelRoleId): string => {
    if (!WORKING_ROLES.includes(role)) return DEFAULT_ROLE_ROUTES.find(item => item.role === role)?.primaryRoute ?? 'deepseek/deepseek-flash'
    const routes = new Map(router().listRoleRoutes().map(item => [item.role, item.primaryRoute]))
    const fits = everyPair(router()).flatMap(pair => CHOICE_IDS.map((choice) => {
      const score = WORKING_ROLES.filter(other => other !== role && routes.get(other) === routeForChoice(pair, choice, other)).length
      return { pair, choice, score: score + (llm().isProviderConfigured(pair.provider) ? 0.5 : 0) + (choice === 'mixed' ? 0.1 : 0) }
    })).sort((a, b) => b.score - a.score)[0]
    return fits === undefined ? 'deepseek/deepseek-flash' : routeForChoice(fits.pair, fits.choice, role)
  }
  const useUsual = (role: ModelRoleId): void => {
    const primaryRoute = usualRoute(role)
    const pair = everyPair(router()).find(item => item.fast === primaryRoute || item.best === primaryRoute)
    router().setRoleRoute(role, { primaryRoute, fallbackRoute: pair === undefined ? primaryRoute : primaryRoute === pair.fast ? pair.best : pair.fast, priority: 'balanced', isByHand: false })
  }

  /** A model for trying a provider, where the owner named none. */
  const trialModel = (id: string): string | undefined => {
    const own = router().listCustomProviders().find(item => item.id === id)
    return own === undefined ? cheapest(findProviderPreset(id)?.models ?? []) : own.models.find(model => !NO_CHAT.test(model)) ?? own.models[0]
  }
  /** One real question. It throws when the provider refuses, with `undo` done, so that nothing broken is kept. */
  const tryModel = async (id: string, model: string, undo: () => void = () => undefined, refusals: ReadonlySet<LlmProblemKind> = REFUSED): Promise<{ works: boolean, words: string, said: string }> => {
    const trial = await llm().tryRoute(`${id}/${model}`)
    if (trial.works) return { works: true, words: `${nameOf(id)} answers.`, said: trial.text }
    const words = trial.problem.words.replaceAll(id, nameOf(id))
    if (refusals.has(trial.problem.kind)) {
      undo()
      throw new RequestError(words)
    }
    return { works: false, words, said: '' }
  }

  const checkKey = (key: string): void => { if (/\s/.test(key)) throw new RequestError('A key has no spaces in it. Copy it again.') }
  const checkAddress = (address: string): void => { if (!/^https?:\/\/[^\s/]+/i.test(address)) throw new RequestError('An address starts with http:// or https://.') }
  const put = (name: string, value: string | undefined): void => { if (value === undefined || value === '') vault().deleteSecret(name); else vault().setSecret(name, value) }
  /** What the vault itself holds. A value from the server's own settings must not get copied into it. */
  const kept = (name: string): string | undefined => vault().listVaultKeys().includes(name) ? vault().resolve(name) : undefined
  const needPreset = (id: string): ProviderPresetSpec => {
    const preset = PROVIDER_PRESETS.find(item => item.id === id)
    if (preset === undefined) throw new RequestError('Unknown provider.')
    return preset
  }
  const needModel = (route: string): { provider: string, model: string } => {
    const { provider, model } = splitRoute(route)
    if (!route.includes('/') || model === '') throw new RequestError('Choose a model.')
    if (!llm().isProviderConfigured(provider)) throw new RequestError('Add this provider first.')
    return { provider, model }
  }

  const read = (): object => {
    const saved = new Map(router().listRoleRoutes().map(item => [item.role, item]))
    return {
      learns: router().learns,
      lately: router().recentRuns(8).map(({ at, kind, route, effort, why }) => ({ at, work: KINDS[kind], model: modelName(route), effort, why })),
      work: WORK.map(([id, label]) => {
        const { primaryRoute } = router().resolveRolePlan(id)
        return { id, label, route: primaryRoute, model: modelName(primaryRoute), provider: nameOf(splitRoute(primaryRoute).provider), isUsual: saved.get(id)?.primaryRoute === usualRoute(id), effort: saved.get(id)?.effort ?? '' }
      }),
      providers: llm().listProviderStatuses().map(item => ({
        id: item.id,
        name: nameOf(item.id),
        isOwn: item.isCustom,
        // Their keys have a place on the page above.
        isUsual: PROVIDER_TIERS.some(pair => pair.provider === item.id && pair.key !== undefined),
        configured: item.configured,
        needsKey: !item.keyOptional,
        address: item.baseUrl,
        protocol: item.protocol,
        page: item.keysUrl ?? '',
        regions: (item.regions ?? []).map(({ name, baseUrl }) => ({ name, address: baseUrl })),
        models: item.models.map(({ id, name }) => ({ id, name })).slice(0, 300),
      })),
      resting: router().listActiveCooldowns().map(({ providerOrRoute, until }) => ({ id: providerOrRoute, name: nameOf(splitRoute(providerOrRoute).provider), until })),
    }
  }

  settleOldRoutes(router())

  const post = (path: string, run: (body: JsonBody) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 16_384))) },
  })

  return [
    http.register({ kind: 'exact', method: 'GET', path: '/api/models', auth: 'required', handler: async (_req, res) => { await sendJson(res, read) } }),

    /** A key for a provider that she knows, or the address of one that runs on a computer of the owner. */
    post('/api/models/provider', async (body) => {
      const preset = needPreset(text(body.id))
      const key = text(body.key)
      const address = text(body.address).replace(/\/+$/, '')
      const [keyName = ''] = preset.apiKeyEnvs
      checkKey(key)
      if (address !== '') checkAddress(address)
      if (key === '' && preset.keyOptional !== true && !llm().isProviderConfigured(preset.id)) throw new RequestError('Paste the key first.')
      if (address === '' && preset.keyOptional === true) throw new RequestError('Write the address first.')

      const before = [keyName, preset.baseUrlEnv ?? ''].filter(Boolean).map(name => [name, kept(name)] as const)
      if (key !== '') vault().setSecret(keyName, key)
      if (address !== '' && preset.baseUrlEnv !== undefined) put(preset.baseUrlEnv, address === preset.baseUrl && preset.keyOptional !== true ? undefined : address)
      const model = trialModel(preset.id)
      if (model === undefined) return { works: true, words: 'Saved.', said: '' }
      return tryModel(preset.id, model, () => { for (const [name, value] of before) put(name, value) })
    }),

    /** A provider of the owner's own: any server that speaks one of the three usual ways. */
    post('/api/models/own', async (body) => {
      const name = text(body.name).replace(/\s+/g, ' ').slice(0, 40)
      const baseUrl = text(body.address).replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
      const key = text(body.key)
      const old = router().listCustomProviders().find(item => item.id === text(body.id))
      if (text(body.id) !== '' && old === undefined) throw new RequestError('This provider is gone.', 404)
      if (name === '') throw new RequestError('Give it a name.')
      checkAddress(baseUrl)
      checkKey(key)
      const isTaken = (wanted: string): boolean => findProviderPreset(wanted) !== undefined || router().listCustomProviders().some(item => item.id === wanted)
      const slug = `own-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || randomBytes(2).toString('hex')}`
      const id = old?.id ?? (isTaken(slug) ? `${slug}-${randomBytes(2).toString('hex')}` : slug)
      const keyName = old?.apiKeyEnv ?? ownId(id)
      const oldKey = kept(keyName)
      const protocol: ProviderProtocol = body.protocol === 'anthropic' || body.protocol === 'gemini' ? body.protocol : 'openai'
      const save = (models: readonly string[]): CustomProviderRecord => router().upsertCustomProvider({
        id, name, protocol, baseUrl, models,
        ...(key === '' && old?.apiKeyEnv === undefined ? {} : { apiKeyEnv: keyName }),
        ...(old?.headers === undefined ? {} : { headers: old.headers }),
        flatRatePlan: old?.flatRatePlan === true,
      })
      const undo = (): void => {
        put(keyName, oldKey)
        if (old === undefined) router().removeCustomProvider(id)
        else { const { updatedAt: _at, ...record } = old; router().upsertCustomProvider(record) }
      }

      if (key !== '') vault().setSecret(keyName, key)
      const wanted = text(body.model)
      save(wanted === '' ? old?.models ?? [] : [wanted])
      const found = await llm().discoverProviderModels(id, { force: true })
      const list = found.source === 'live' ? found.models.map(model => model.id).slice(0, 300) : []
      const model = wanted === '' ? list.find(item => !NO_CHAT.test(item)) ?? old?.models[0] : wanted
      if (model === undefined) {
        undo()
        throw new RequestError(/^HTTP 40[13]$/.test(found.error ?? '') ? `${name} refused the key.`
          : found.error === undefined || /^HTTP|Empty/.test(found.error) ? 'It doesn\'t say which models it has. Write the name of one.'
            : found.error.startsWith('The address of ') ? found.error.replaceAll(id, name)
            : 'Your server can\'t reach this address. Check it, and that the other program is running.')
      }
      const result = await tryModel(id, model, undo, new Set<LlmProblemKind>([...REFUSED, 'unreachable', 'no-model', 'moved', 'other']))
      // The one that answered stands first.
      save([model, ...list.filter(item => item !== model)])
      return { id, ...result }
    }),
    post('/api/models/remove', (body) => {
      const id = text(body.id)
      const own = router().listCustomProviders().find(item => item.id === id)
      if (own === undefined) {
        const preset = needPreset(id)
        for (const name of [...preset.apiKeyEnvs, preset.baseUrlEnv ?? '']) vault().deleteSecret(name)
        if (llm().isProviderConfigured(id)) throw new RequestError('This key stands in the settings file on your server, so it can only be removed there.')
      } else {
        router().removeCustomProvider(id)
        if (own.apiKeyEnv === ownId(id)) vault().deleteSecret(own.apiKeyEnv)
      }
      // Work that used it goes back to the usual model.
      const lost = router().listRoleRoutes().filter(item => splitRoute(item.primaryRoute).provider === id).map(item => item.role)
      for (const role of lost) useUsual(role)
      return { changed: lost.length }
    }),
    post('/api/models/test', async (body) => {
      const id = text(body.id)
      const model = trialModel(id)
      if (model === undefined) throw new RequestError('Choose a model.')
      return tryModel(id, model, undefined, new Set())
    }),
    /** The models that a provider offers now. */
    post('/api/models/look', async (body) => {
      const { models } = await llm().discoverProviderModels(text(body.id))
      return { models: models.map(({ id, name }) => ({ id, name })).filter(model => !NO_CHAT.test(model.id)).slice(0, 300) }
    }),

    /** Which model does a kind of work. `all` is everything that she does for the owner. */
    post('/api/models/work', async (body) => {
      const route = text(body.route)
      const roles = body.id === 'all' ? WORKING_ROLES : WORK.filter(([id]) => id === body.id).flatMap(([id]) => WITH[id] ?? [id])
      if (roles.length === 0) throw new RequestError('There is no such work.')
      if (route === '') {
        for (const role of roles) useUsual(role)
        return { words: 'Saved' }
      }
      const { provider, model } = needModel(route)
      const result = await tryModel(provider, model, undefined, new Set<LlmProblemKind>([...REFUSED, 'no-model']))
      for (const role of roles) {
        const usual = usualRoute(role)
        router().setRoleRoute(role, { primaryRoute: route, fallbackRoute: usual, priority: 'balanced' })
      }
      return { words: result.words }
    }),
    /** How hard she thinks at a kind of work. Empty for what is usual there. */
    post('/api/models/effort', (body) => {
      const roles = WORK.filter(([id]) => id === body.id).flatMap(([id]) => WITH[id] ?? [id])
      const effort = body.effort === '' ? '' : EFFORTS.find(item => item === body.effort)
      if (roles.length === 0) throw new RequestError('There is no such work.')
      if (effort === undefined) throw new RequestError('Choose short, medium or long.')
      for (const role of roles) router().setRoleRoute(role, { effort })
      return { words: 'Saved' }
    }),
    post('/api/models/learns', (body) => {
      router().setLearns(body.on === true)
      return { learns: router().learns }
    }),
    /** After too many requests she leaves a provider alone for a while. The owner may know better. */
    post('/api/models/resume', body => ({ resumed: router().clearRouteCooldown(text(body.id)) })),
  ]
}
