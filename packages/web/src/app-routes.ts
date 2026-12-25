/**
 * What the activity, settings and connections screens show and change.
 * @module @nyx-os/web/app-routes
 */

import { lookup } from 'node:dns/promises'
import type { NyxAgentService, RunRecord } from '@nyx-os/agent'
import type { NyxChannelsService } from '@nyx-os/channels'
import type { AccountBook, NyxForgeService } from '@nyx-os/forge'
import {
  DOMAIN_SETTING,
  chosenDomain,
  parseDomain,
  publicAddress,
  writeText,
  type CredentialsVault,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type SettingsStore,
  type ToolRegistry,
} from '@nyx-os/kernel'
import type { NyxLlmService } from '@nyx-os/llm'
import type { MemoryCategory, NyxMemoryService } from '@nyx-os/memory'
import type { NyxMeshService } from '@nyx-os/mesh'
import type { NyxMissionsService } from '@nyx-os/missions'
import type { NyxPulseService } from '@nyx-os/pulse'
import type { ModelRoleId, NyxRouterService, SubscriptionPlanId } from '@nyx-os/router'
import { DEFAULT_POLICY_GROUPS, readOwnChoices, readPolicy, type NyxSentinelService } from '@nyx-os/sentinel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

/** Keys that the app may set. Everything else stays in the advanced view. */
const APP_KEYS: Readonly<Record<string, string>> = {
  DEEPSEEK_API_KEY: 'DeepSeek',
  OPENAI_API_KEY: 'OpenAI',
  ANTHROPIC_API_KEY: 'Anthropic',
  GEMINI_API_KEY: 'Google Gemini',
  XAI_API_KEY: 'xAI',
  OPENROUTER_API_KEY: 'OpenRouter',
}

/** Subscription plan OAuth tokens unlocked when plan sign-in is turned on. */
const PLAN_KEYS: Readonly<Record<string, string>> = {
  ANTHROPIC_OAUTH_TOKEN: 'Claude Max / Pro (Anthropic)',
  OPENAI_OAUTH_TOKEN: 'ChatGPT Pro / Plus (OpenAI)',
  GOOGLE_OAUTH_ACCESS_TOKEN: 'Gemini Ultra (Google)',
  COPILOT_GITHUB_TOKEN: 'GitHub Copilot',
  XAI_OAUTH_TOKEN: 'X Premium / SuperGrok (xAI)',
}

const DEFAULT_SUBSCRIPTIONS: readonly SubscriptionPlanId[] = ['claude-max', 'chatgpt-pro', 'gemini-ultra', 'x-premium']
const VALID_SUB_IDS = new Set<SubscriptionPlanId>([
  'claude-max',
  'chatgpt-pro',
  'gemini-ultra',
  'x-premium',
  'magpie-pool',
  'github-copilot',
  'kimi-code',
  'glm-coding-plan',
  'volcengine-coding-plan',
  'qwen-token-plan',
])

function parsePlanSubscriptions(raw: string | undefined): SubscriptionPlanId[] {
  if (raw === undefined || raw.trim().length === 0) return [...DEFAULT_SUBSCRIPTIONS]
  return raw
    .split(',')
    .map(item => item.trim().toLowerCase() as SubscriptionPlanId)
    .filter(item => VALID_SUB_IDS.has(item))
}

/** Where she searches the web. Without any of them she asks DuckDuckGo, which often refuses programs. */
const SEARCH_KEYS: Readonly<Record<string, string>> = { SEARXNG_URL: 'Your own SearXNG server', BRAVE_API_KEY: 'Brave Search', TAVILY_API_KEY: 'Tavily' }

/** The roles that talk with the owner or work for them. Background jobs always use the cheapest model. */
/** She always asks before she says yes to something of her own, so there is nothing to choose. */
const HIDDEN_GROUPS = new Set(DEFAULT_POLICY_GROUPS.filter(group => group.isHidden === true).map(group => group.id))
const WORKING_ROLES: readonly ModelRoleId[] = ['coordinator', 'architect', 'coder', 'researcher', 'companion']

type ModelChoiceId = 'fast' | 'mixed' | 'best'

interface ProviderTierPair {
  readonly provider: string
  readonly label: string
  readonly fast: string
  readonly best: string
}

const PROVIDER_TIERS: readonly ProviderTierPair[] = [
  { provider: 'deepseek', label: 'DeepSeek', fast: 'deepseek/deepseek-flash', best: 'deepseek/deepseek-v4-pro' },
  { provider: 'anthropic', label: 'Anthropic', fast: 'anthropic/claude-sonnet-5-5', best: 'anthropic/claude-opus-5-5' },
  { provider: 'openai', label: 'OpenAI', fast: 'openai/gpt-6-luna', best: 'openai/gpt-6.2-astra' },
  { provider: 'google', label: 'Google Gemini', fast: 'google/gemini-3.8-flash', best: 'google/gemini-4-neon' },
  { provider: 'xai', label: 'xAI', fast: 'xai/grok-4.3', best: 'xai/grok-4.7' },
  { provider: 'openrouter', label: 'OpenRouter', fast: 'openrouter/deepseek/deepseek-v4.1-flash-1017', best: 'openrouter/anthropic/claude-opus-5.5' },
  { provider: 'github-copilot', label: 'GitHub Copilot', fast: 'github-copilot/claude-sonnet-5.5', best: 'github-copilot/claude-opus-5.5' },
  { provider: 'magpie', label: 'Magpie', fast: 'magpie/group/smart', best: 'magpie/group/opus-anywhere' },
]

function normalizeTierProvider(provider: string): string {
  const lower = provider.trim().toLowerCase()
  if (lower === 'gemini' || lower === 'google-ai-ultra') return 'google'
  if (lower === 'copilot') return 'github-copilot'
  if (lower === 'deepseek-official') return 'deepseek'
  return lower
}

function routeForChoice(pair: ProviderTierPair, choice: ModelChoiceId, role: ModelRoleId): string {
  if (choice === 'fast') return pair.fast
  if (choice === 'best') return pair.best
  return role === 'architect' || role === 'researcher' ? pair.best : pair.fast
}

const CHOICE_IDS: readonly ModelChoiceId[] = ['fast', 'mixed', 'best']

/** About three minutes of speech, as the app sends it. */
const MAX_RECORDING_BYTES = 8_388_608

const MEMORY_CATEGORIES = new Set(['identity', 'preference', 'goal', 'relationship', 'project', 'routine', 'episodic', 'knowledge'])

/** Try the way that a phone takes: the name, the open ports, the certificate, and that it is she who answers. */
async function testDomain(domain: string): Promise<{ works: boolean, reason?: string }> {
  try {
    await lookup(domain)
  } catch {
    return { works: false, reason: `Nobody knows ${domain} yet. Where you got the domain, add an A record for it with your server's IP address. It can take a while until it counts everywhere.` }
  }
  // The server opens her ports a moment after she got the domain, so give it a little time.
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((resolve) => { setTimeout(resolve, 2000) })) {
    if (await fetch(`https://${domain}/api/health`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) }).then(() => true, () => false)) break
  }
  try {
    const answer = await fetch(`https://${domain}/api/address/allowed?domain=${domain}`, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
    if (answer.ok && await answer.text() === 'yes') return { works: true }
    return { works: false, reason: `Another server answers at ${domain}. Check that its A record has the IP address of this server.` }
  } catch (error) {
    const why = error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error)
    return { works: false, reason: `${domain} is known, but Nyx can't be reached there yet. Check that it leads to this server and that ports 80 and 443 are open at your provider too. (${why.slice(0, 200)})` }
  }
}

/** What went wrong, for the owner to read. */
async function inWords<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw new RequestError(error instanceof Error ? error.message : String(error))
  }
}

/** An answer without a step stands in the chat. Here it would only hide what she did. */
const isWorthShowing = (run: RunRecord): boolean => run.parentId === '' && (run.status !== 'done' || run.toolCalls > 0 || /^\[Scheduled Task|^Execute mission step/.test(run.title))

/** How a finished turn ended, in her own words. */
function outcomeOf(agent: NyxAgentService, run: RunRecord): string {
  if (run.status !== 'done') return ''
  const said = agent.listMessages(run.sessionId, 60).findLast(message => message.role === 'assistant' && message.content.trim() !== '' && message.createdAt >= run.createdAt && message.createdAt <= run.endedAt + 1000)
  return said === undefined || said.content.trim() === 'NOTHING_TO_TELL' ? '' : said.content.trim().slice(0, 300)
}

export function registerAppRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const memory = (): NyxMemoryService => kernel.require<NyxMemoryService>('memory')
  const router = (): NyxRouterService => kernel.require<NyxRouterService>('router')
  const pulse = (): NyxPulseService => kernel.require<NyxPulseService>('pulse')
  const settings = (): SettingsStore => kernel.require<SettingsStore>('settings')

  const get = (path: string, read: (url: URL) => object | Promise<object>): Disposer => http.register({
    kind: 'exact',
    method: 'GET',
    path,
    auth: 'required',
    handler: async (_req, res, url) => { await sendJson(res, () => read(url)) },
  })
  const post = (path: string, run: (body: JsonBody) => object | Promise<object>, maxBytes: number = 262_144): Disposer => http.register({
    kind: 'exact',
    method: 'POST',
    path,
    auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, maxBytes))) },
  })

  const activePair = (): ProviderTierPair => {
    const llm = kernel.get<NyxLlmService>('llm')
    const currentProv = normalizeTierProvider(router().resolveRolePlan('coordinator').primaryRoute.split('/')[0] ?? '')
    const current = PROVIDER_TIERS.find(entry => entry.provider === currentProv)
    if (current !== undefined && llm?.isProviderConfigured(current.provider) === true) return current
    return PROVIDER_TIERS.find(entry => llm?.isProviderConfigured(entry.provider) === true) ?? (PROVIDER_TIERS[0] as ProviderTierPair)
  }

  const readModelChoice = (): string => {
    // What really answers, because a route without a key gives way to another one.
    const routes = WORKING_ROLES.map(role => [role, router().resolveRolePlan(role).primaryRoute] as const)
    for (const pair of PROVIDER_TIERS) {
      for (const choice of CHOICE_IDS) {
        if (routes.every(([role, route]) => route === routeForChoice(pair, choice, role))) return choice
      }
    }
    return 'custom'
  }

  const accounts = (): AccountBook | undefined => kernel.get<NyxForgeService>('forge')?.accounts
  const needAccounts = (): AccountBook => {
    const book = accounts()
    if (book === undefined) throw new RequestError('Accounts are not available here.')
    return book
  }
  const environment = (name: string): string | undefined => kernel.require<CredentialsVault>('vault').resolve(name)
  const canSetAddress = (): boolean => environment('NYX_DOMAIN_IN_APP') === 'true'
  const readAddress = (): object => ({
    canChange: canSetAddress(),
    domain: chosenDomain(settings()) ?? '',
    url: publicAddress(settings(), environment('NYX_PUBLIC_URL')) ?? '',
  })

  return [
    get('/api/activity', () => {
      const today = router().dailySummary()
      const missions = kernel.get<NyxMissionsService>('missions')
      return {
        approvals: kernel.get<NyxSentinelService>('sentinel')?.pendingApprovals() ?? [],
        drafts: kernel.get<NyxForgeService>('forge')?.listDrafts('pending') ?? [],
        runs: agent().listRuns({ limit: 200 }).filter(isWorthShowing).slice(0, 60).map(run => ({ ...run, outcome: outcomeOf(agent(), run) })),
        missions: (missions?.listMissions() ?? []).filter(mission => mission.status !== 'completed' && mission.status !== 'failed').slice(0, 20),
        commitments: memory().listCommitments('open').slice(0, 30),
        spend: { todayUsd: today.totalCostUsd, limitUsd: today.dailyBudgetUsd },
      }
    }),
    get('/api/drafts', (url) => {
      const forge = kernel.get<NyxForgeService>('forge')
      const ids = (url.searchParams.get('ids') ?? '').split(',').slice(0, 50)
      return { drafts: ids.map(id => forge?.getDraft(id)).filter(draft => draft !== undefined) }
    }),
    post('/api/drafts/decide', async (body) => {
      const edited = typeof body.changes === 'object' && body.changes !== null ? JSON.stringify(body.changes) : undefined
      const draft = await inWords(() => kernel.require<NyxForgeService>('forge').decideDraft({ id: text(body.id), decision: body.decision === 'approve' ? 'approve' : 'reject', ...(edited === undefined ? {} : { editedPayloadJson: edited }) }))
      return { draft }
    }, 1_048_576),
    post('/api/activity/finish-commitment', body => ({ finished: memory().completeCommitment(text(body.id)) })),

    post('/api/activity/mission', (body) => {
      const missions = kernel.require<NyxMissionsService>('missions')
      const id = text(body.id)
      if (missions.getMission(id) === undefined) throw new RequestError('That project is gone.', 404)
      if (body.drop === true) missions.dropMission(id)
      else missions.resumeMission(id, text(body.answer).slice(0, 4000))
      return {}
    }),

    get('/api/nyx', () => {
      const vault = kernel.require<CredentialsVault>('vault')
      const channels = kernel.get<NyxChannelsService>('channels')
      const llm = kernel.get<NyxLlmService>('llm')
      const active = activePair()
      return {
        persona: memory().getPersona(),
        avatar: memory().getBotAvatar('primary'),
        outsideSteps: settings().get('outsideSteps') === 'go' ? 'go' : 'ask',
        policy: readPolicy(settings()).filter(group => !HIDDEN_GROUPS.has(group.id)),
        quietHours: pulse().quietHours,
        models: {
          choice: readModelChoice(),
          activeProvider: active.provider,
          providers: PROVIDER_TIERS.filter(entry => llm?.isProviderConfigured(entry.provider) === true).map(entry => ({ id: entry.provider, label: entry.label })),
          keys: vault.listSecretStatus(Object.keys(APP_KEYS)).map(entry => ({ name: entry.key, label: APP_KEYS[entry.key], configured: entry.configured })),
          planSignIn: {
            enabled: llm?.allowPlanSignIn ?? false,
            keys: vault.listSecretStatus(Object.keys(PLAN_KEYS)).map(entry => ({ name: entry.key, label: PLAN_KEYS[entry.key], configured: entry.configured })),
          },
          dailyLimitUsd: router().dailySummary().dailyBudgetUsd,
          privateModel: kernel.get<NyxMeshService>('mesh')?.listOnlinePcGpuNodes()[0]?.models[0] ?? null,
        },
        accounts: accounts()?.list() ?? [],
        search: vault.listSecretStatus(Object.keys(SEARCH_KEYS)).map(entry => ({ name: entry.key, label: SEARCH_KEYS[entry.key], configured: entry.configured })),
        voice: {
          canListen: llm?.canTranscribe() ?? false,
          canSpeak: llm?.canSpeak() ?? false,
          listenUrl: vault.resolve('SOVEREIGN_PC_STT_URL') ?? '',
          speakUrl: vault.resolve('SOVEREIGN_TTS_URL') ?? '',
        },
        connections: channels?.listAccess() ?? [],
        turnedAway: channels?.listBlockedSenders() ?? [],
        memoryCount: memory().stats().totalMemories,
      }
    }),
    post('/api/nyx/outside-steps', (body) => {
      if (body.choice !== 'ask' && body.choice !== 'go') throw new RequestError('Choose whether she asks first or goes ahead.')
      settings().set('outsideSteps', body.choice)
      return {}
    }),
    post('/api/nyx/policy', (body) => {
      const id = text(body.id)
      const choice = text(body.choice)
      const group = HIDDEN_GROUPS.has(id) ? undefined : DEFAULT_POLICY_GROUPS.find(item => item.id === id)
      // An empty choice follows the one for all steps that reach other people.
      if (group === undefined || !(['allow', 'ask', 'deny'].includes(choice) || (choice === '' && group.isOutside === true))) throw new RequestError('Choose always, ask or never for one of the groups.')
      const { [id]: _old, ...others } = readOwnChoices(settings().get('policy'))
      settings().set('policy', choice === '' ? others : { ...others, [id]: choice })
      return {}
    }),
    post('/api/nyx/quiet-hours', (body) => {
      const quietHours = { startHour: Number(body.startHour), endHour: Number(body.endHour), timeZone: text(body.timeZone) }
      try {
        pulse().setQuietHours(quietHours)
      } catch (error) {
        throw new RequestError(error instanceof Error ? error.message : String(error))
      }
      settings().set('quietHours', quietHours)
      return {}
    }),
    post('/api/nyx/model', (body) => {
      const requestedProvider = text(body.provider)
      const pair = requestedProvider !== ''
        ? PROVIDER_TIERS.find(entry => entry.provider === normalizeTierProvider(requestedProvider))
        : activePair()
      if (pair === undefined) throw new RequestError('Unknown provider.')
      const rawChoice = text(body.choice)
      const currentChoice = readModelChoice()
      const name = rawChoice !== ''
        ? rawChoice
        : (requestedProvider !== '' ? (CHOICE_IDS.includes(currentChoice as ModelChoiceId) ? currentChoice : 'mixed') : '')
      if (!CHOICE_IDS.includes(name as ModelChoiceId)) throw new RequestError('Choose fast, mixed or best.')
      const choice = name as ModelChoiceId
      for (const role of WORKING_ROLES) {
        const primaryRoute = routeForChoice(pair, choice, role)
        router().setRoleRoute(role, { primaryRoute, fallbackRoute: primaryRoute === pair.fast ? pair.best : pair.fast })
      }
      return { provider: pair.provider, choice }
    }),
    post('/api/nyx/plan-sign-in', (body) => {
      const enabled = body.enabled === true
      const vault = kernel.require<CredentialsVault>('vault')
      settings().set('allowPlanSignIn', enabled)
      kernel.require<NyxLlmService>('llm').setAllowPlanSignIn(enabled)
      router().setSubscriptions(enabled ? parsePlanSubscriptions(vault.resolve('SOVEREIGN_SUBSCRIPTIONS')) : [])
      return { enabled }
    }),
    post('/api/nyx/key', (body) => {
      const name = text(body.name)
      const isPlanKey = Object.hasOwn(PLAN_KEYS, name)
      if (!Object.hasOwn(APP_KEYS, name) && !Object.hasOwn(SEARCH_KEYS, name) && !isPlanKey) throw new RequestError('That key can\'t be set here.')
      if (isPlanKey && !kernel.require<NyxLlmService>('llm').allowPlanSignIn) throw new RequestError('Turn on plan sign-in first.')
      const vault = kernel.require<CredentialsVault>('vault')
      const value = text(body.value)
      if (value === '') vault.deleteSecret(name)
      else if (/\s/.test(value)) throw new RequestError('A key has no spaces in it. Copy it again.')
      else if (name.endsWith('_URL') && !/^https?:\/\/[^\s/]+/.test(value)) throw new RequestError('An address starts with http:// or https://.')
      else vault.setSecret(name, value)
      return { configured: vault.has(name) }
    }),
    post('/api/nyx/account', async (body) => {
      const optional = (name: string): Record<string, string> => text(body[name]) === '' ? {} : { [name]: text(body[name]) }
      const account = await inWords(() => needAccounts().add({ provider: text(body.provider), ...optional('address'), ...optional('password'), ...optional('name'), ...optional('label'), ...optional('user'), ...optional('imapHost'), ...optional('smtpHost'), ...optional('caldav'), ...optional('link') }))
      return { account }
    }),
    post('/api/nyx/account/microsoft', async body => inWords(() => needAccounts().startMicrosoft({ client: text(body.client), address: text(body.address), name: text(body.name) }))),
    post('/api/nyx/account/microsoft/finish', async body => ({ account: await inWords(() => needAccounts().finishMicrosoft(text(body.id))) ?? null })),
    post('/api/nyx/account/remove', body => ({ removed: needAccounts().remove(text(body.id)) })),
    post('/api/nyx/test-search', async () => {
      const out = await kernel.require<ToolRegistry>('tools').get('web_search')?.execute({ query: 'weather forecast', limit: 1 }, { sessionId: 'test-search', actor: 'owner', kernel }) as { results?: unknown[], searchedWith?: string, problems?: string[] } | undefined
      return { works: (out?.results?.length ?? 0) > 0, with: out?.searchedWith ?? '', problems: out?.problems ?? [] }
    }),
    post('/api/nyx/daily-limit', (body) => {
      const usd = typeof body.usd === 'number' || text(body.usd) !== '' ? Number(body.usd) : Number.NaN
      if (!Number.isFinite(usd) || usd < 0 || usd > 10_000) throw new RequestError('Write an amount in dollars, or 0 for no limit.')
      router().setDailyBudget(usd)
      settings().set('dailyLimitUsd', usd)
      return { usd }
    }),
    // Asks the provider for its list of models, which is free and shows whether the key works.
    post('/api/nyx/test-model', async (body) => {
      const llm = kernel.require<NyxLlmService>('llm')
      const target = text(body.provider) ? normalizeTierProvider(text(body.provider)) : activePair().provider
      try {
        const { models } = await llm.discoverProviderModels(target, { force: true })
        return { works: true, provider: target, models: models.length }
      } catch (error) {
        return { works: false, provider: target, reason: error instanceof Error ? error.message.slice(0, 300) : String(error) }
      }
    }),

    // Her address for the phone. The web server in front of her gets a certificate as soon as the domain is set here.
    get('/api/address', () => readAddress()),
    post('/api/address', (body) => {
      if (!canSetAddress()) throw new RequestError('This server gets its address from its own web server, so it can\'t be changed here.', 409)
      const typed = text(body.domain)
      const domain = typed === '' ? '' : parseDomain(typed)
      if (domain === undefined) throw new RequestError('Write only the name, for example nyx.example.com.')
      settings().set(DOMAIN_SETTING, domain)
      return readAddress()
    }),
    post('/api/address/test', async () => {
      const domain = chosenDomain(settings())
      if (domain === undefined) throw new RequestError('Set a domain first.')
      return testDomain(domain)
    }),
    // The web server in front of her asks this before it gets a certificate for a name.
    http.register({
      kind: 'exact',
      method: 'GET',
      path: '/api/address/allowed',
      auth: 'anonymous',
      handler: (_req, res, url) => {
        const domain = chosenDomain(settings())
        const isAllowed = domain !== undefined && url.searchParams.get('domain')?.toLowerCase() === domain
        writeText(res, isAllowed ? 200 : 404, 'text/plain; charset=utf-8', isAllowed ? 'yes' : 'no')
      },
    }),

    get('/api/computers', () => ({
      computers: (kernel.get<NyxMeshService>('mesh')?.listNodes() ?? []).map(({ id, name, platform, lastSeenAt, telemetryJson }) => {
        const { gpuAvailable, skydiveReady, llmModels } = JSON.parse(telemetryJson || '{}') as { gpuAvailable?: boolean, skydiveReady?: boolean, llmModels?: string[] }
        return { id, name, platform, lastSeenAt, isOnline: Date.now() - lastSeenAt < 90_000, models: gpuAvailable === true ? llmModels ?? [] : [], sharesScreen: skydiveReady === true }
      }),
    })),
    post('/api/computers/remove', body => ({ removed: kernel.get<NyxMeshService>('mesh')?.removeNode(text(body.id)) ?? false })),

    get('/api/memories', (url) => {
      const query = url.searchParams.get('q')?.trim() ?? ''
      return { memories: query === '' ? memory().listRecent(100) : memory().recall({ query, limit: 50 }).map(hit => hit.record) }
    }),
    post('/api/memories/save', (body) => {
      const content = text(body.content)
      if (content === '') throw new RequestError('Write what she should remember.')
      const category = MEMORY_CATEGORIES.has(text(body.category)) ? text(body.category) as MemoryCategory : 'knowledge'
      const input = { category, content, pinned: body.pinned === true, source: 'app', trustTier: 'owner-verified' as const }
      const id = text(body.id)
      // A correction replaces the old entry, so she can't recall both.
      if (id !== '' && !memory().forget(id)) throw new RequestError('That memory is gone already.', 404)
      return { memory: memory().remember({ ...input, ...(text(body.key) === '' ? {} : { key: text(body.key) }) }) }
    }),
    post('/api/memories/forget', body => ({ forgotten: memory().forget(text(body.id)) })),

    // Speech services on the owner's own computers, so that no recording leaves the house.
    post('/api/nyx/voice', (body) => {
      const vault = kernel.require<CredentialsVault>('vault')
      const urls = [['SOVEREIGN_PC_STT_URL', text(body.listenUrl)], ['SOVEREIGN_TTS_URL', text(body.speakUrl)]] as const
      for (const [, url] of urls) {
        if (url !== '' && !/^https?:\/\/[^\s/]+/.test(url)) throw new RequestError('An address starts with http:// or https://.')
      }
      for (const [name, url] of urls) {
        if (url === '') vault.deleteSecret(name)
        else vault.setSecret(name, url)
      }
      return {}
    }),
    post('/api/voice/transcribe', async (body) => {
      const llm = kernel.require<NyxLlmService>('llm')
      if (!llm.canTranscribe()) throw new RequestError('Nyx has no way to turn speech into text yet. Add one under Settings, Voice.', 409)
      const audio = text(body.audio)
      if (audio === '') throw new RequestError('The recording is empty.')
      try {
        const heard = await llm.transcribeAudio({ dataBase64: audio, mimeType: text(body.mimeType) || 'audio/wav', signal: AbortSignal.timeout(60_000) })
        return { text: heard.text }
      } catch (error) {
        throw new RequestError(`The speech service didn't work: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`, 422)
      }
    }, MAX_RECORDING_BYTES),
    post('/api/voice/speak', async (body) => {
      const llm = kernel.require<NyxLlmService>('llm')
      const words = text(body.text).slice(0, 2000)
      if (words === '' || !llm.canSpeak()) throw new RequestError('Nyx has no voice of her own yet.', 409)
      try {
        const { mimeType, dataBase64 } = await llm.synthesizeSpeech({ text: words, signal: AbortSignal.timeout(30_000) })
        return { mimeType, audio: dataBase64 }
      } catch (error) {
        throw new RequestError(`The voice service didn't work: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`, 422)
      }
    }),
  ]
}
