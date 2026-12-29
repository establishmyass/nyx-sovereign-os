/**
 * AI providers beyond the usual ones, addresses of the owner's own, and a model for each kind of work. What the owner
 * sets here is tried with a real question first, and what a provider refuses isn't kept.
 * @module @nyx-os/web/provider-routes
 */

import { isDeepStrictEqual } from 'node:util'
import { randomBytes } from 'node:crypto'
import type { NyxCodingService } from '@nyx-os/coding'
import type { SettingsStore, CredentialsVault, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { readInferencePolicy, saveInferencePolicy, PROVIDER_PRESETS, findCatalogModel, findProviderPreset, splitRoute, type CatalogModelSpec, type NyxLlmService, type ProviderPresetSpec, type ProviderProtocol, type ResolvedEndpoint } from '@nyx-os/llm'
import { DEFAULT_ROLE_ROUTES, EFFORTS, MODEL_ROLE_IDS, type ModelRoleId, type NyxRouterService, type WorkKind } from '@nyx-os/router'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { CHOICE_IDS, PROVIDER_TIERS, WORKING_ROLES, everyPair, providerName, routeForChoice, selectionEffort, settleOldRoutes } from './model-choice.ts'

/** The kinds of work that can have a model of their own. */
const WORK: readonly (readonly [ModelRoleId, string])[] = [
  ['coordinator', 'Talking with you'],
  ['companion', 'Bots'],
  ['architect', 'Hard thinking'],
  ['coder', 'Goals'],
  ['vision-gui', 'Looking at pictures'],
  ['heartbeat-daemon', 'Plans and background work'],
]
/** What the owner reads about her last pieces of work. */
const KINDS: Readonly<Record<WorkKind, string>> = { chat: 'Talking with you', helper: 'Bots', goal: 'Goals', check: 'Second look at a goal', repair: 'Goals, after a try that fell short', plan: 'Plans', notes: 'Notes', picture: 'Looking at pictures' }
/** Helpers from before still have the work called research. It goes along with the hard thinking. */
const WITH: Partial<Readonly<Record<ModelRoleId, readonly ModelRoleId[]>>> = { architect: ['architect', 'researcher'] }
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
  /** The key travels directly to its candidate. The running service keeps the previous endpoint
   * until a reply arrives. A provider error may echo the candidate's key. */
  const tryModel = async (id: string, model: string, options: { endpoint?: ResolvedEndpoint, label?: string, testOnly?: boolean, allowMissingModel?: boolean } = {}): Promise<{ works: boolean, words: string, said: string }> => {
    const label = options.label ?? nameOf(id)
    const { endpoint } = options
    const route = `${id}/${model}`
    const effort = selectionEffort(route)
    const trial = await llm().tryRoute(route, { ...(endpoint ? { endpoint } : {}), ...(effort ? { effort } : {}) })
    const clean = (words: string): string => {
      const safe = vault().redact(words)
      return endpoint?.apiKey ? safe.replaceAll(endpoint.apiKey, '…') : safe
    }
    if (trial.works) return { works: true, words: `${label} answers.`, said: clean(trial.text) }
    const words = trial.problem.kind === 'other' ? 'No reply. Check the address and model ID.' : clean(trial.problem.words.replaceAll(id, label))
    if (!options.testOnly && !(options.allowMissingModel && trial.problem.kind === 'no-model')) throw new RequestError(words)
    return { works: false, words, said: '' }
  }

  const checkKey = (key: string): void => { if (/\s/.test(key)) throw new RequestError('A key has no spaces in it. Copy it again.') }
  const checkAddress = (address: string): void => {
    const url = URL.parse(address)
    if (!url || !/^https?:\/\/[^\s/]+/i.test(address)) throw new RequestError('An address starts with http:// or https://.')
    if (url.username || url.password || url.search || url.hash) throw new RequestError('Check the server address. Do not include credentials or query parameters.')
  }
  const needFreshKey = (): never => { throw new RequestError('The address changed. Enter a key for this address.') }
  const stale = (): never => { throw new RequestError('The destination changed. Refresh and check it again.', 409) }
  /** Detect edits from another device while waiting. Roll back vault entries only, never copy a server setting. */
  const snapshot = (names: readonly string[]): (() => void) => {
    const entries = names.map(name => ({ name, saved: vault().listVaultKeys().includes(name), value: vault().resolve(name) }))
    return () => {
      if (entries.some(({ name, saved, value }) => vault().resolve(name) !== value || vault().listVaultKeys().includes(name) !== saved)) stale()
    }
  }
  const save = (entries: Record<string, string>, install?: () => void): void => {
    const before = Object.keys(entries).map(name => [name, vault().listVaultKeys().includes(name) ? vault().resolve(name) : undefined] as const)
    try {
      for (const [name, value] of Object.entries(entries)) vault().setSecret(name, value)
      install?.()
    } catch (error) {
      for (const [name, value] of before) {
        if (value === undefined) vault().deleteSecret(name)
        else vault().setSecret(name, value)
      }
      throw error
    }
  }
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
      recordOrigins: router().recordOrigins,
      privacy: readInferencePolicy(kernel.get<SettingsStore>('settings')),
      activity: router().modelActivity(),
      insights: router().routingInsights().filter(item => item.judged > 0).map(item => ({
        ...item,
        work: KINDS[item.kind as WorkKind] ?? item.kind,
        selected: { ...item.selected, model: modelName(item.selected.route) },
      })),
      learns: router().learns,
      lately: router().recentRuns(8).map(({ at, kind, route, effort, why }) => ({ at, work: KINDS[kind], model: modelName(route), effort, why })),
      work: WORK.map(([id, label]) => {
        const { primaryRoute, fallbackRoute } = router().resolveRolePlan(id)
        const entry = saved.get(id)
        const fixed = entry?.isByHand === true && entry.primaryRoute === entry.fallbackRoute
        return {
          id, label, route: primaryRoute, model: modelName(primaryRoute), provider: nameOf(splitRoute(primaryRoute).provider),
          fixed, isUsual: !entry?.isByHand && entry?.primaryRoute === usualRoute(id), effort: entry?.effort ?? '',
          ...(fallbackRoute === primaryRoute ? {} : { fallbackProvider: nameOf(splitRoute(fallbackRoute).provider) }),
        }
      }),
      providers: llm().listProviderStatuses().map(item => ({
        id: item.id,
        name: nameOf(item.id),
        isOwn: item.isCustom,
        // Their keys have a place on the page above.
        isUsual: PROVIDER_TIERS.some(pair => pair.provider === item.id && pair.key !== undefined),
        configured: item.configured,
        needsKey: !item.keyOptional,
        flatRatePlan: item.flatRatePlan,
        subscriptionAgent: item.subscriptionAgent ?? '',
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
      if (preset.subscriptionAgent !== undefined) {
        throw new RequestError('Sign in with this subscription plan under Settings, Coding agents.')
      }
      const key = text(body.key)
      const address = text(body.address).replace(/\/+$/, '')
      const [keyName = ''] = preset.apiKeyEnvs
      checkKey(key)
      if (address !== '') checkAddress(address)
      if (key === '' && preset.keyOptional !== true && !llm().isProviderConfigured(preset.id)) throw new RequestError('Paste the key first.')
      if (address === '' && preset.keyOptional === true) throw new RequestError('Write the address first.')

      const model = trialModel(preset.id)
      if (model === undefined) throw new RequestError('Choose a model.')
      const unchanged = snapshot([...preset.apiKeyEnvs, ...(preset.baseUrlEnv ? [preset.baseUrlEnv] : [])])
      const current = await llm().resolveEndpoint(`${preset.id}/${model}`)
      const changed = address !== '' && address !== current.baseUrl.replace(/\/+$/, '')
      if (changed && !preset.baseUrlEnv) throw new RequestError('This provider has a fixed address.')
      if (changed && !key && (current.apiKey || current.extraHeaders)) needFreshKey()
      const endpoint: ResolvedEndpoint = changed
        ? { provider: preset.id, model, baseUrl: address, protocol: preset.protocol, ...(key ? { apiKey: key } : {}) }
        : { ...current, ...(key ? { apiKey: key } : {}) }
      // A first key may be accepted even if this account lacks the catalog's cheapest model.
      // Never replace a working connection on the strength of such a reply.
      const allowMissingModel = !llm().isProviderConfigured(preset.id) && !changed
      // Local installations only have the models their owner downloaded.
      const found = preset.keyOptional ? await llm().inspectModels(endpoint) : undefined
      const chosen = found?.models.find(item => !NO_CHAT.test(item.id))?.id ?? model
      const result = await tryModel(preset.id, chosen, { endpoint: { ...endpoint, model: chosen }, allowMissingModel })
      unchanged()
      save({
        ...(key ? { [keyName]: key } : {}),
        ...(address && preset.baseUrlEnv ? { [preset.baseUrlEnv]: address } : {}),
      })
      if (result.works && found?.models.length) kernel.emit('llm:models', llm().knowModels(preset.id, found.models, Date.now()))
      return result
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
      const isTaken = (wanted: string): boolean => findProviderPreset(wanted) !== undefined || router().listCustomProviders().some(item => item.id === wanted) || vault().has(ownId(wanted))
      const slug = `own-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || randomBytes(2).toString('hex')}`
      const id = old?.id ?? (isTaken(slug) ? `${slug}-${randomBytes(2).toString('hex')}` : slug)
      const protocol: ProviderProtocol = body.protocol === 'anthropic' || body.protocol === 'gemini' ? body.protocol : 'openai'
      const changed = old !== undefined && (old.baseUrl.replace(/\/+$/, '') !== baseUrl || old.protocol !== protocol)
      if (changed && !key && (old?.apiKeyEnv || old?.headers)) needFreshKey()
      const keyName = old?.apiKeyEnv ?? ownId(id)
      const unchanged = snapshot([keyName])
      const apiKey = key || (!changed && old?.apiKeyEnv ? vault().resolve(old.apiKeyEnv) : undefined)
      const headers = changed ? undefined : old?.headers
      const wanted = text(body.model)
      const endpoint: ResolvedEndpoint = {
        provider: id, model: wanted, protocol, baseUrl,
        ...(apiKey ? { apiKey } : {}), ...(headers ? { extraHeaders: headers } : {}),
      }
      // A different address may charge differently. Do not borrow a previous local exemption
      // or that server's cached rates to authorize a paid probe.
      const found = await llm().inspectModels(endpoint)
      const local = !apiKey && !headers && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname)
      if (!local && old && (changed || (key && !old.apiKeyEnv)) && router().dailySummary().dailyBudgetUsd > 0) {
        throw new RequestError('I cannot verify the maximum price at the new address with this daily limit.')
      }
      const list = found.models.map(model => model.id).slice(0, 300)
      const model = wanted || list.find(item => !NO_CHAT.test(item)) || old?.models[0]
      if (!model) {
        throw new RequestError(/^HTTP 40[13]$/.test(found.error ?? '') ? `${name} refused the key.`
          : found.error === undefined || /^HTTP|Empty/.test(found.error) ? 'It doesn\'t say which models it has. Write the name of one.'
            : found.error.startsWith('The address of ') ? found.error.replaceAll(id, name)
            : 'Your server can\'t reach this address. Check it, and that the other program is running.')
      }
      const result = await tryModel(id, model, { endpoint: { ...endpoint, model }, label: name })
      unchanged()
      if (JSON.stringify(router().listCustomProviders().find(item => item.id === id)) !== JSON.stringify(old)) stale()
      save(key ? { [keyName]: key } : {}, () => {
        router().upsertCustomProvider({
          id, name, protocol, baseUrl, models: [model, ...list.filter(item => item !== model)],
          ...(key || old?.apiKeyEnv ? { apiKeyEnv: keyName } : {}),
          ...(headers ? { headers } : {}), flatRatePlan: !changed && old?.flatRatePlan === true,
        })
      })
      if (found.models.length > 0) kernel.emit('llm:models', llm().knowModels(id, found.models, Date.now()))
      return { id, ...result }
    }),
    post('/api/models/remove', async (body) => {
      const id = text(body.id)
      const own = router().listCustomProviders().find(item => item.id === id)
      if (own === undefined) {
        const preset = needPreset(id)
        if (preset.subscriptionAgent !== undefined) {
          const coding = kernel.get<NyxCodingService>('coding')
          if (coding?.isSignedIn(preset.subscriptionAgent) === true) {
            await coding.signOut(preset.subscriptionAgent)
          }
          if (llm().isProviderConfigured(id)) {
            throw new RequestError('This plan comes from the signed-in CLI on your computer. Sign out in that CLI or set NYX_DISABLE_LOCAL_CLI_PLANS=1 to disable it.')
          }
        } else {
          for (const name of [...preset.apiKeyEnvs, preset.baseUrlEnv ?? '']) vault().deleteSecret(name)
          if (llm().isProviderConfigured(id)) throw new RequestError('This key stands in the settings file on your server, so it can only be removed there.')
        }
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
      return tryModel(id, model, { testOnly: true })
    }),
    /** The models that a provider offers now. */
    post('/api/models/look', async (body) => {
      const { models } = await llm().discoverProviderModels(text(body.id))
      return { models: models.map(({ id, name }) => ({ id, name })).filter(model => !NO_CHAT.test(model.id)).slice(0, 300) }
    }),

    /** A named recipient never implicitly authorizes a second provider. */
    post('/api/models/work', async (body) => {
      const route = text(body.route)
      const roles = body.id === 'all' ? MODEL_ROLE_IDS : WORK.filter(([id]) => id === body.id).flatMap(([id]) => WITH[id] ?? [id])
      if (roles.length === 0) throw new RequestError('There is no such work.')
      if (route === '') {
        for (const role of roles) useUsual(role)
        return { words: 'Saved' }
      }
      const { provider, model } = needModel(route)
      const before = JSON.stringify(router().listRoleRoutes())
      const endpoint = await llm().resolveEndpoint(route, true)
      const result = await tryModel(provider, model, { endpoint })
      const current = await llm().resolveEndpoint(route, true)
      if (!isDeepStrictEqual(endpoint, current) || before !== JSON.stringify(router().listRoleRoutes())) stale()
      if (body.id === 'all') router().useOnly(route, selectionEffort(route))
      else for (const role of roles) {
        router().setRoleRoute(role, { primaryRoute: route, fallbackRoute: route, priority: 'balanced', isByHand: true })
      }
      return { words: result.words }
    }),
    /** How hard she thinks at a kind of work. Empty for what is usual there. */
    post('/api/models/effort', (body) => {
      const roles = WORK.filter(([id]) => id === body.id).flatMap(([id]) => WITH[id] ?? [id])
      const effort = body.effort === '' || body.effort === 'max' ? body.effort : EFFORTS.find(item => item === body.effort)
      if (roles.length === 0) throw new RequestError('There is no such work.')
      if (effort === undefined) throw new RequestError('Choose a thinking level.')
      for (const role of roles) router().setRoleRoute(role, { effort })
      return { words: 'Saved' }
    }),
    post('/api/models/history', body => {
      if (body.clear === true && body.enabled === undefined) router().clearOriginHistory()
      else if (typeof body.enabled === 'boolean' && body.clear === undefined && body.previous === router().recordOrigins) router().setOriginHistory(body.enabled)
      else throw new RequestError('Settings changed. Refresh and check again.', 409)
      return { enabled: router().recordOrigins }
    }),
    post('/api/models/privacy', body => {
      const settings = kernel.require<SettingsStore>('settings')
      if (!isDeepStrictEqual(body.previous, readInferencePolicy(settings))) throw new RequestError('Settings changed. Refresh and check again.', 409)
      try { saveInferencePolicy(settings, body.policy) }
      catch { throw new RequestError('Cannot save model privacy settings. Use one exact origin per line, without paths or credentials.') }
      return { policy: readInferencePolicy(settings) }
    }),
    post('/api/models/learns', (body) => {
      router().setLearns(body.on === true)
      return { learns: router().learns }
    }),
    /** After too many requests she leaves a provider alone for a while. The owner may know better. */
    post('/api/models/resume', body => ({ resumed: router().clearRouteCooldown(text(body.id)) })),
  ]
}
