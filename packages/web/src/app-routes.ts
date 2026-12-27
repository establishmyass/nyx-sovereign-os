/**
 * What the activity, settings and connections screens show and change.
 * @module @nyx-os/web/app-routes
 */

import { lookup } from 'node:dns/promises'
import { isBareZone, isOpen, isTimeZone, type NyxAgentService, type NyxGoalsService, type RunRecord } from '@nyx-os/agent'
import { qrSvg } from '@nyx-os/auth'
import type { NyxChannelsService } from '@nyx-os/channels'
import type { AccountBook, NyxForgeService } from '@nyx-os/forge'
import {
  DOMAIN_SETTING,
  chosenDomain,
  lookUpThrough,
  parseDomain,
  publicAddress,
  readWayOut,
  writeText,
  type CredentialsVault,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type SettingsStore,
  type AbilityRegistry,
} from '@nyx-os/kernel'
import type { NyxLlmService } from '@nyx-os/llm'
import { toScope, type MemoryCategory, type NyxMemoryService } from '@nyx-os/memory'
import type { NyxMeshService } from '@nyx-os/mesh'
import type { NyxPulseService } from '@nyx-os/pulse'
import type { NyxRouterService } from '@nyx-os/router'
import { DEFAULT_POLICY_GROUPS, readOwnChoices, readPolicy, type NyxSentinelService } from '@nyx-os/sentinel'
import { SEARCH_SLOT, type SearchMaker } from '@nyx-os/slots'
import { OWN_SERVER, type NyxVoiceService } from '@nyx-os/voice'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { OWNER } from './version-routes.ts'
import { CHOICE_IDS, PROVIDER_TIERS, activePair, chooseModels, normalizeTierProvider, readModelChoice, tiersOf, type ModelChoiceId, thinksWith } from './model-choice.ts'

/** Keys that the app may set. The other keys have pages of their own. */
const APP_KEYS: Readonly<Record<string, string>> = {
  DEEPSEEK_API_KEY: 'DeepSeek',
  OPENAI_API_KEY: 'OpenAI',
  ANTHROPIC_API_KEY: 'Anthropic',
  GEMINI_API_KEY: 'Google Gemini',
  XAI_API_KEY: 'xAI',
  OPENROUTER_API_KEY: 'OpenRouter',
}

/** She always asks before she says yes to something of her own, so there is nothing to choose. */
const HIDDEN_GROUPS = new Set(DEFAULT_POLICY_GROUPS.filter(group => group.isHidden === true).map(group => group.id))

/** About three minutes of speech, as the app sends it. */
const MAX_RECORDING_BYTES = 8_388_608

const MEMORY_CATEGORIES = new Set(['identity', 'preference', 'goal', 'relationship', 'project', 'routine', 'episodic', 'knowledge'])

/** Try the way that a phone takes: the name, the open ports, the certificate, and that it is she who answers. */
export async function testDomain(domain: string): Promise<{ works: boolean, reason?: string }> {
  const wayOut = readWayOut()
  try {
    if (wayOut === undefined) await lookup(domain)
    else if ((await lookUpThrough(wayOut, domain, { isHerOwn: true })).length === 0) throw new Error('nobody knows it')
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
const isWorthShowing = (run: RunRecord): boolean => run.parentId === '' && !(run.status === 'done' && run.title.startsWith('[Goal check]')) && (run.status !== 'done' || run.toolCalls > 0 || /^\[(?:Scheduled Task|Goal\])/.test(run.title))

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

  const accounts = (): AccountBook | undefined => kernel.get<NyxForgeService>('forge')?.accounts
  const searchSlot = () => kernel.get<AbilityRegistry>('abilities')?.slot<SearchMaker>(SEARCH_SLOT)
  const searchMakers = (): SearchMaker[] => searchSlot()?.makers ?? []
  const needAccounts = (): AccountBook => {
    const book = accounts()
    if (book === undefined) throw new RequestError('Accounts are not available here.')
    return book
  }
  const environment = (name: string): string | undefined => kernel.require<CredentialsVault>('vault').resolve(name)
  const canSetAddress = (): boolean => environment('NYX_DOMAIN_IN_APP') === 'true'
  /** For the camera of the phone. An address that only this computer knows helps nobody there. */
  const drawAddress = (url = ''): string => url.startsWith('https:') ? qrSvg(`${url}/`, 'QR code with her address') : ''
  const readAddress = (): object => ({
    canChange: canSetAddress(),
    domain: chosenDomain(settings()) ?? '',
    url: publicAddress(settings(), environment('NYX_PUBLIC_URL')) ?? '',
    qr: drawAddress(publicAddress(settings(), environment('NYX_PUBLIC_URL'))),
  })

  return [
    get('/api/activity', () => {
      const today = router().dailySummary()
      const goals = kernel.get<NyxGoalsService>('goals')
      return {
        approvals: kernel.get<NyxSentinelService>('sentinel')?.pendingApprovals() ?? [],
        drafts: kernel.get<NyxForgeService>('forge')?.listDrafts('pending') ?? [],
        runs: agent().listRuns({ limit: 200 }).filter(isWorthShowing).slice(0, 60).map(run => ({ ...run, outcome: outcomeOf(agent(), run) })),
        goals: (goals?.list() ?? []).filter(isOpen).map(({ id, title, wish, status, question, why, waitUntil, notes, limitUsd, usedUsd, turns }) => ({
          id, title, wish, status, question, why, waitUntil, notes, limitUsd, usedUsd, turns, isWorking: goals?.isWorkingOn(id) === true,
          happened: goals?.events(id, 40).filter(event => ['turn', 'refused', 'answer', 'limits'].includes(event.kind)).slice(-6).map(({ at, kind, text: words }) => ({ at, kind, text: words.slice(0, 600) })),
        })),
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
    post('/api/activity/finish-commitment', body => ({ finished: memory().completeCommitment(text(body.id), 'owner') })),

    post('/api/activity/goal', (body) => {
      const goals = kernel.require<NyxGoalsService>('goals')
      const id = text(body.id)
      if (goals.get(id) === undefined) throw new RequestError('That goal is gone.', 404)
      return inWords(async () => {
        switch (body.decision) {
          case 'go-on': goals.answer(id, text(body.answer).slice(0, 4000)); break
          case 'pause': goals.pause(id); break
          case 'drop': goals.drop(id); break
          case 'done': goals.finish(id); break
          case 'limit': goals.setLimit(id, Number(text(body.limitUsd).replace(',', '.'))); break
          default: throw new Error('Say what to do with it.')
        }
        return {}
      })
    }),

    get('/api/nyx', () => {
      const vault = kernel.require<CredentialsVault>('vault')
      const channels = kernel.get<NyxChannelsService>('channels')
      const llm = kernel.get<NyxLlmService>('llm')
      const active = activePair(router(), llm)
      return {
        persona: memory().getPersona(),
        avatar: memory().getBotAvatar('primary'),
        outsideSteps: settings().get('outsideSteps') === 'go' ? 'go' : 'ask',
        policy: readPolicy(settings(), kernel.get<NyxSentinelService>('sentinel')?.isWorkspaceSeparate() === true).filter(group => !group.isHidden),
        quietHours: pulse().quietHours,
        needsTimeZone: !isTimeZone(settings().get('timeZone')) || isBareZone(settings().get('timeZone') as string),
        models: {
          choice: readModelChoice(router()),
          activeProvider: active.provider,
          thinksWith: thinksWith(router(), llm),
          providers: PROVIDER_TIERS.filter(entry => llm?.isProviderConfigured(entry.provider) === true).map(entry => ({ id: entry.provider, label: entry.label })),
          keys: vault.listSecretStatus(Object.keys(APP_KEYS)).map(entry => ({ name: entry.key, label: APP_KEYS[entry.key], configured: entry.configured })),
          dailyLimitUsd: router().dailySummary().dailyBudgetUsd,
        },
        accounts: accounts()?.list() ?? [],
        search: searchMakers().flatMap(maker => maker.needs === undefined ? [] : [{ id: maker.id, name: maker.needs.name, label: maker.needs.label, about: maker.needs.about ?? '', configured: vault.has(maker.needs.name), isOptional: maker.needs.isOptional === true, trouble: searchSlot()?.lastingTroubleOf(maker)?.words ?? '' }]),
        voice: {
          canListen: kernel.get<NyxVoiceService>('voice')?.canHear() ?? false,
          canSpeak: kernel.get<NyxVoiceService>('voice')?.canSpeak() ?? false,
          listenUrl: vault.resolve(OWN_SERVER.hear) ?? '',
          speakUrl: vault.resolve(OWN_SERVER.speak) ?? '',
        },
        connections: channels?.listAccess() ?? [],
        turnedAway: channels?.listBlockedSenders() ?? [],
        telegramDecides: channels?.telegramDecides ?? { questions: false, drafts: false },
        x: kernel.get<NyxForgeService>('forge')?.x.owner?.username ?? '',
        memoryCount: memory().stats().totalMemories,
      }
    }),
    post('/api/nyx/outside-steps', (body) => {
      if (body.choice !== 'ask' && body.choice !== 'go') throw new RequestError('Choose whether she asks first or goes ahead.')
      settings().set('outsideSteps', body.choice)
      if (typeof settings().get('autonomyPreset') === 'string' && settings().get('autonomyPreset') !== '') {
        settings().set('autonomyPreset', '')
      }
      if (body.choice === 'ask') kernel.get<NyxSentinelService>('sentinel')?.endTrust()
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
      if (choice !== 'allow') kernel.get<NyxSentinelService>('sentinel')?.endTrust()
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
        ? tiersOf(router()).find(entry => entry.provider === normalizeTierProvider(requestedProvider))
        : activePair(router(), kernel.get<NyxLlmService>('llm'))
      if (pair === undefined) throw new RequestError('Unknown provider.')
      const rawChoice = text(body.choice)
      const currentChoice = readModelChoice(router())
      const name = rawChoice !== ''
        ? rawChoice
        : (requestedProvider !== '' ? (CHOICE_IDS.includes(currentChoice as ModelChoiceId) ? currentChoice : 'mixed') : '')
      if (!CHOICE_IDS.includes(name as ModelChoiceId)) throw new RequestError('Choose fast, mixed or best.')
      const choice = name as ModelChoiceId
      chooseModels(router(), pair, choice)
      return { provider: pair.provider, choice }
    }),
    post('/api/nyx/key', (body) => {
      const name = text(body.name)
      if (!Object.hasOwn(APP_KEYS, name) && !searchMakers().some(({ needs }) => needs?.name === name)) throw new RequestError('That key can\'t be set here.')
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
      const account = await inWords(() => needAccounts().add({ provider: text(body.provider), ...optional('address'), ...optional('password'), ...optional('name'), ...optional('label'), ...optional('user'), ...optional('imapHost'), ...optional('smtpHost'), ...optional('caldav'), ...optional('link'), isHers: body.isHers === true }))
      return { account }
    }),
    post('/api/nyx/account/microsoft', async body => inWords(() => needAccounts().startMicrosoft({ client: text(body.client), address: text(body.address), name: text(body.name) }))),
    post('/api/nyx/account/microsoft/finish', async body => ({ account: await inWords(() => needAccounts().finishMicrosoft(text(body.id))) ?? null })),
    post('/api/nyx/account/remove', body => ({ removed: needAccounts().remove(text(body.id)) })),
    post('/api/nyx/daily-limit', (body) => {
      const usd = typeof body.usd === 'number' || text(body.usd) !== '' ? Number(body.usd) : Number.NaN
      if (!Number.isFinite(usd) || usd < 0 || usd > 10_000) throw new RequestError('Write an amount in dollars, or 0 for no limit.')
      router().setDailyBudget(usd)
      settings().set('dailyLimitUsd', usd)
      return { usd }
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
      computers: (kernel.get<NyxMeshService>('mesh')?.listNodes() ?? []).map(({ id, name, platform, lastSeenAt }) => ({ id, name, platform, lastSeenAt, isOnline: Date.now() - lastSeenAt < 90_000 })),
    })),
    post('/api/computers/pair', () => ({ code: kernel.require<NyxMeshService>('mesh').createPairingCode().code })),
    post('/api/computers/remove', body => ({ removed: kernel.get<NyxMeshService>('mesh')?.removeNode(text(body.id)) ?? false })),

    get('/api/memories', async (url) => {
      const query = url.searchParams.get('q')?.trim() ?? ''
      return { memories: query === '' ? memory().listRecent(100) : (await memory().recallAsync({ query, limit: 50 })).map(hit => hit.record) }
    }),
    post('/api/memories/save', (body) => {
      const content = text(body.content)
      if (content === '') throw new RequestError('Write what she should remember.')
      const category = MEMORY_CATEGORIES.has(text(body.category)) ? text(body.category) as MemoryCategory : 'knowledge'
      const id = text(body.id)
      return inWords(async () => {
        const input = { category, content, pinned: body.pinned === true, source: 'app', trustTier: 'owner-verified' as const, ...(text(body.scope) === '' ? {} : { scope: toScope(text(body.scope)) }) }
        if (id === '') return { memory: memory().remember(input, OWNER) }
        const saved = memory().remember({ ...input, id }, OWNER)
        // They read it and wrote it, so it is theirs now.
        kernel.get<NyxSentinelService>('sentinel')?.trustItem(id)
        return { memory: saved }
      })
    }),
    post('/api/memories/forget', body => ({ forgotten: memory().forget(text(body.id), OWNER) })),

    // Speech services on the owner's own computers, so that no recording leaves the house.
    post('/api/nyx/voice', (body) => {
      const vault = kernel.require<CredentialsVault>('vault')
      const voice = kernel.require<NyxVoiceService>('voice')
      const urls = [[OWN_SERVER.hear, text(body.listenUrl)], [OWN_SERVER.speak, text(body.speakUrl)]] as const
      for (const [, url] of urls) {
        if (url !== '' && !voice.knows(url)) throw new RequestError('Write it like http://192.168.1.20:8080/v1, or like tcp://192.168.1.20:10300 for a program that speaks Wyoming.')
      }
      for (const [name, url] of urls) {
        if (url === '') vault.deleteSecret(name)
        else vault.setSecret(name, url)
      }
      return {}
    }),
    post('/api/voice/transcribe', async (body) => {
      const voice = kernel.require<NyxVoiceService>('voice')
      if (!voice.canHear()) throw new RequestError('Nyx has no way to turn speech into text yet. Add one under Settings, Voice.', 409)
      const audio = text(body.audio)
      if (audio === '') throw new RequestError('The recording is empty.')
      try {
        return { text: await voice.hear({ bytes: Buffer.from(audio, 'base64'), mimeType: text(body.mimeType) || 'audio/wav' }) }
      } catch (error) {
        throw new RequestError(`The speech service didn't work: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`, 422)
      }
    }, MAX_RECORDING_BYTES),
    post('/api/voice/speak', async (body) => {
      const voice = kernel.require<NyxVoiceService>('voice')
      const words = text(body.text).slice(0, 2000)
      if (words === '' || !voice.canSpeak()) throw new RequestError('Nyx has no voice of her own yet.', 409)
      try {
        const { mimeType, bytes } = await voice.speak(words, { signal: AbortSignal.timeout(30_000) })
        return { mimeType, audio: bytes.toString('base64') }
      } catch (error) {
        throw new RequestError(`The voice service didn't work: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`, 422)
      }
    }),
  ]
}
