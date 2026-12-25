/**
 * Setting her up in the app, one step at a time. Nothing counts as connected before a real call showed that it works:
 * a sentence from the AI model, a page from the search, a mail from the mailbox, her own answer at her address.
 * The same page later shows what works and what is missing.
 * @module @nyx-os/web/setup-routes
 */

import { trySearch, type NyxAgentService, type SearchTrial } from '@nyx-os/agent'
import { qrSvg } from '@nyx-os/auth'
import type { AccountBook, NyxForgeService } from '@nyx-os/forge'
import { chosenDomain, publicAddress, type CredentialsVault, type Disposer, type NyxHttpServer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import { LASTING_PROBLEMS, splitRoute, type NyxLlmService } from '@nyx-os/llm'
import type { NyxMemoryService, PersonaArchetype } from '@nyx-os/memory'
import type { NyxRouterService } from '@nyx-os/router'
import { testDomain } from './app-routes.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { CHOICE_IDS, PROVIDER_TIERS, activePair, chooseModels, dayCost, keyPage, readModelChoice, type ModelChoiceId } from './model-choice.ts'

const STEP_IDS = ['you', 'model', 'search', 'accounts', 'phone', 'first'] as const
type StepId = typeof STEP_IDS[number]

/**
 * - `works`: a real call showed it. `weak`: it works, but not reliably.
 * - `broken`: a real call failed, or she failed with it since. `untried`: it is set, and nobody has tried it.
 * - `missing`: it isn't set up.
 */
type StepState = 'works' | 'weak' | 'broken' | 'untried' | 'missing'

interface Check {
  readonly state: 'works' | 'weak' | 'broken'
  readonly words: string
  readonly at: number
  /** What was tried. After a change it says nothing any more. */
  readonly of: string
}

interface SavedSetup {
  readonly checks?: Readonly<Record<string, Check>>
  /** The steps that the owner finished or left out. */
  readonly passed?: readonly string[]
  readonly isFinished?: boolean
  readonly isHidden?: boolean
  /** She was in use before this setup existed, so the owner made the first choices long ago. */
  readonly isOlder?: boolean
}

interface StepView {
  readonly id: StepId
  readonly state: StepState
  readonly words: string
  readonly at?: number
  /** What came back in the real call, to show that it is real. */
  readonly said?: string
}

const SEARCH_SERVICES: Readonly<Record<string, { readonly label: string, readonly page: string, readonly about: string }>> = {
  TAVILY_API_KEY: { label: 'Tavily', page: 'https://app.tavily.com', about: '1,000 searches a month are free, and it asks for no card.' },
  BRAVE_API_KEY: { label: 'Brave Search', page: 'https://api-dashboard.search.brave.com', about: 'An index of its own. About 1,000 searches a month are covered by its free credit.' },
  SEARXNG_URL: { label: 'Your own SearXNG server', page: '', about: 'The most private way, if you run one already.' },
}

/** The address of the server, as the setup on the server saw it. Only one that the internet can reach helps the owner. */
export function readServerAddress(saved: string | undefined): string {
  if (saved === undefined || !/^[\d.]{7,15}$|^[\da-f:]{3,39}$/i.test(saved)) return ''
  return /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fe80:|f[cd]|::1$)/i.test(saved) ? '' : saved
}

export function registerSetupRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const settings = (): SettingsStore => kernel.require<SettingsStore>('settings')
  const vault = (): CredentialsVault => kernel.require<CredentialsVault>('vault')
  const llm = (): NyxLlmService => kernel.require<NyxLlmService>('llm')
  const router = (): NyxRouterService => kernel.require<NyxRouterService>('router')
  const memory = (): NyxMemoryService => kernel.require<NyxMemoryService>('memory')
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const accounts = (): AccountBook | undefined => kernel.get<NyxForgeService>('forge')?.accounts

  const readSaved = (): SavedSetup => {
    const saved = settings().get('setup')
    return typeof saved === 'object' && saved !== null && !Array.isArray(saved) ? saved as SavedSetup : {}
  }
  const isOlder = (): boolean => readSaved().isOlder ?? (settings().get('setup') === undefined && agent().listSessions(1).length > 0)
  const save = (patch: SavedSetup): void => { settings().set('setup', { ...readSaved(), isOlder: isOlder(), ...patch }) }
  const keep = (id: StepId, check: Omit<Check, 'at'>): StepView => {
    const at = Date.now()
    save({ checks: { ...readSaved().checks, [id]: { ...check, at } } })
    return { id, state: check.state, words: check.words, at }
  }

  const isIntroduced = (): boolean => { const saved = readSaved(); return saved.passed?.includes('you') === true || saved.isFinished === true || isOlder() }

  /** The model that answers the owner now. */
  const answeringRoute = async (): Promise<string> => {
    const { primaryRoute, fallbackRoute } = router().resolveRolePlan('coordinator')
    return fallbackRoute !== undefined && await llm().missingKey(primaryRoute) !== undefined && await llm().missingKey(fallbackRoute) === undefined ? fallbackRoute : primaryRoute
  }
  const labelOf = (route: string): string => {
    const { provider } = splitRoute(route)
    return PROVIDER_TIERS.find(item => item.provider === provider)?.label ?? provider
  }
  const searchKeys = (): string[] => Object.keys(SEARCH_SERVICES).filter(name => vault().has(name))
  const address = (): string => publicAddress(settings(), vault().resolve('NYX_PUBLIC_URL')) ?? ''

  const keepSearch = (trial: SearchTrial): StepView => {
    const of = searchKeys().join()
    if (!trial.works) return keep('search', { state: 'broken', words: trial.problems.join(' '), of })
    if (trial.with !== 'DuckDuckGo') return keep('search', { state: 'works', words: `It works, with ${trial.with}.`, of })
    return keep('search', { state: 'weak', words: of === '' ? 'It works right now with DuckDuckGo, which often turns away servers.' : `Only DuckDuckGo answers right now. ${trial.problems.join(' ')}`, of })
  }

  // ── Real calls ───────────────────────────────────────────────────────────
  const checks: Readonly<Record<StepId, () => Promise<StepView>>> = {
    async model() {
      if (await agent().isKeyMissing()) return view('model')
      const route = await answeringRoute()
      const trial = await llm().tryRoute(route)
      return trial.works
        ? { ...keep('model', { state: 'works', words: `${labelOf(route)} answers, and your key works.`, of: route }), said: trial.text }
        : keep('model', { state: 'broken', words: trial.problem.words, of: route })
    },
    async search() { return keepSearch(await trySearch(name => vault().resolve(name))) },
    async accounts() {
      const book = accounts()
      const all = book?.list() ?? []
      if (book === undefined || all.length === 0) return view('accounts')
      const problems: string[] = []
      let unread = 0
      let next = ''
      if (all.some(item => item.hasMail)) {
        try {
          const found = await book.search({ unread: true, limit: 1 })
          unread = found.mails.length + found.more
          problems.push(...found.problems)
        } catch (error) {
          problems.push(error instanceof Error ? error.message : String(error))
        }
      }
      if (all.some(item => item.hasCalendar)) {
        const found = await book.events(Date.now(), Date.now() + 7 * 86_400_000)
        next = found.events.find(event => event.start >= Date.now())?.title ?? ''
        problems.push(...found.problems)
      }
      const of = all.map(item => item.id).join()
      if (problems.length > 0) return keep('accounts', { state: 'broken', words: problems.join(' ').slice(0, 400), of })
      const seen = [
        all.some(item => item.hasMail) ? unread === 0 ? 'no unread mail' : unread === 1 ? '1 unread mail' : `${unread} unread mails` : '',
        next === '' ? '' : `next in your calendar: ${next}`,
      ].filter(Boolean).join(', ')
      return keep('accounts', { state: 'works', words: seen === '' ? 'She can read it.' : `She can read it: ${seen}.`, of })
    },
    async phone() {
      const domain = chosenDomain(settings())
      if (domain === undefined) return view('phone')
      const trial = await testDomain(domain)
      return keep('phone', trial.works
        ? { state: 'works', words: `Your phone reaches her at ${domain}.`, of: domain }
        : { state: 'broken', words: trial.reason ?? 'It didn\'t work.', of: domain })
    },
    async you() { return view('you') },
    async first() { return view('first') },
  }

  // ── What is known without a call ─────────────────────────────────────────
  async function view(id: StepId): Promise<StepView> {
    const saved = readSaved()
    const last = saved.checks?.[id]
    const known = (of: string, untried: string): StepView => last === undefined || last.of !== of
      ? { id, state: 'untried', words: untried }
      : { id, state: last.state, words: last.words, at: last.at }
    switch (id) {
      case 'model': {
        if (await agent().isKeyMissing()) return { id, state: 'missing', words: 'Without it she can\'t think or answer.' }
        const route = await answeringRoute()
        const problem = llm().problemOf(splitRoute(route).provider)
        // What went wrong in a chat since the last test counts more than the test.
        if (problem !== undefined && LASTING_PROBLEMS.has(problem.kind) && problem.at > (last?.at ?? 0)) return { id, state: 'broken', words: problem.words, at: problem.at }
        return known(route, `${labelOf(route)} is set, but nobody has tried it yet.`)
      }
      case 'search': return known(searchKeys().join(), 'Nobody has tried it yet. Without it she knows nothing new.')
      case 'accounts': {
        const all = accounts()?.list() ?? []
        if (all.length === 0) return { id, state: 'missing', words: 'Without them she can\'t see your day, your appointments or who waits for an answer.' }
        const problem = all.find(item => item.problem !== '')
        return problem === undefined ? known(all.map(item => item.id).join(), 'Connected, but nobody has tried it since.') : { id, state: 'broken', words: `${problem.address || problem.label}: ${problem.problem}` }
      }
      case 'phone': {
        const domain = chosenDomain(settings())
        if (domain !== undefined) return known(domain, `Her address is ${domain}, but nobody has tried it yet.`)
        const url = address()
        return url.startsWith('https:') ? { id, state: 'works', words: `Your phone reaches her at ${url.replace(/^https:\/\//, '')}.` } : { id, state: 'missing', words: 'Without an address of her own you reach her only from this computer.' }
      }
      case 'you': return isIntroduced() ? { id, state: 'works', words: `She calls you ${memory().getPersona().ownerTitle}.` } : { id, state: 'untried', words: 'What she calls you, and how she talks.' }
      case 'first': return agent().listScheduledTasks().some(task => task.enabled && task.scheduleKind !== 'once') ? { id, state: 'works', words: 'She does something for you by herself.' } : { id, state: 'missing', words: 'Nothing comes by itself yet, like a brief in the morning.' }
    }
  }

  const readSetup = async (): Promise<object> => {
    const saved = readSaved()
    const persona = memory().getPersona()
    const active = activePair(router(), llm())
    const url = address()
    return {
      steps: await Promise.all(STEP_IDS.map(view)),
      passed: saved.passed ?? [],
      isFinished: saved.isFinished === true,
      you: { ownerTitle: persona.ownerTitle, agentName: persona.agentName, archetype: persona.archetype, isChosen: isIntroduced() },
      model: {
        provider: active.provider,
        choice: readModelChoice(router()),
        dailyLimitUsd: router().dailySummary().dailyBudgetUsd,
        providers: PROVIDER_TIERS.filter(item => item.key !== undefined).map(({ provider, label, key, about, pay, fast }) => ({
          id: provider, label, key, about, pay: pay ?? '', page: keyPage(provider), dayUsd: dayCost(fast), configured: key !== undefined && vault().has(key),
        })),
      },
      search: Object.entries(SEARCH_SERVICES).map(([key, service]) => ({ key, ...service, configured: vault().has(key) })),
      accounts: accounts()?.list() ?? [],
      phone: { canChange: vault().resolve('NYX_DOMAIN_IN_APP') === 'true', domain: chosenDomain(settings()) ?? '', url, serverAddress: readServerAddress(vault().resolve('NYX_SERVER_ADDRESS')), qr: url.startsWith('https:') ? qrSvg(`${url}/`, 'QR code with her address') : '' },
    }
  }

  const get = (path: string, read: () => Promise<object>): Disposer => http.register({ kind: 'exact', method: 'GET', path, auth: 'required', handler: async (_req, res) => { await sendJson(res, read) } })
  const post = (path: string, run: (body: JsonBody) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 16_384))) },
  })
  const pass = (id: string): void => { save({ passed: [...new Set([...readSaved().passed ?? [], id])] }) }

  return [
    get('/api/setup', readSetup),
    /** One line for the first screen: what the owner should look at, if anything. */
    get('/api/setup/notice', async () => {
      const saved = readSaved()
      const steps = await Promise.all((['model', 'accounts'] as const).map(view))
      const broken = steps.find(step => step.state === 'broken' || step.id === 'model' && step.state === 'missing')
      if (broken !== undefined) return { notice: { step: broken.id, kind: broken.state, words: broken.words } }
      if (saved.isFinished === true || saved.isHidden === true) return { notice: null }
      return { notice: { step: '', kind: isOlder() ? 'look' : 'open', words: '' } }
    }),
    post('/api/setup/check', async (body) => {
      const id = STEP_IDS.find(step => step === body.id)
      if (id === undefined) throw new RequestError('There is nothing like that to try.')
      return { step: await checks[id]() }
    }),
    post('/api/setup/you', (body) => {
      const title = text(body.ownerTitle).replace(/\s+/g, ' ')
      if (title.length > 40) throw new RequestError('Please use at most 40 characters.')
      const archetype = text(body.archetype)
      memory().updatePersona({ ...(title === '' ? {} : { ownerTitle: title }), ...(archetype === '' ? {} : { archetype: archetype as PersonaArchetype }) })
      pass('you')
      return {}
    }),
    /**
     * Try a key with a real call, and save it unless the provider refused it. An account without money or a provider
     * with a bad hour says nothing against the key.
     */
    post('/api/setup/key', async (body) => {
      const name = text(body.name)
      const value = text(body.value)
      const pair = PROVIDER_TIERS.find(item => item.key === name)
      if (pair === undefined && !Object.hasOwn(SEARCH_SERVICES, name)) throw new RequestError('That key can\'t be set here.')
      if (value === '') throw new RequestError(name.endsWith('_URL') ? 'Write the address first.' : 'Paste the key first.')
      if (/\s/.test(value)) throw new RequestError('A key has no spaces in it. Copy it again.')
      if (name.endsWith('_URL') && !/^https?:\/\/[^\s/]+/.test(value)) throw new RequestError('An address starts with http:// or https://.')

      if (pair !== undefined) {
        const trial = await llm().tryRoute(pair.fast, { apiKey: value })
        if (!trial.works && (trial.problem.kind === 'refused-key' || trial.problem.kind === 'not-allowed')) throw new RequestError(trial.problem.words)
        vault().setSecret(name, value)
        const choice = readModelChoice(router())
        chooseModels(router(), pair, CHOICE_IDS.includes(choice as ModelChoiceId) ? choice as ModelChoiceId : 'mixed')
        return { step: trial.works
          ? { ...keep('model', { state: 'works', words: `${pair.label} answers, and your key works.`, of: await answeringRoute() }), said: trial.text }
          : keep('model', { state: 'broken', words: trial.problem.words, of: await answeringRoute() }) }
      }
      const trial = await trySearch(asked => asked === name ? value : undefined, { onlyKeys: true })
      const isBusy = trial.problems.some(problem => /too many searches/.test(problem))
      if (!trial.works && !isBusy) throw new RequestError(trial.problems.join(' ') || 'It found nothing.')
      vault().setSecret(name, value)
      return { step: { ...keepSearch(trial), said: trial.found } }
    }),
    post('/api/setup/pass', (body) => {
      const id = STEP_IDS.find(step => step === body.id)
      if (id === undefined) throw new RequestError('There is no such step.')
      pass(id)
      return {}
    }),
    post('/api/setup/finish', () => { save({ isFinished: true }); return {} }),
    post('/api/setup/hide', () => { save({ isHidden: true }); return {} }),

    // The same tests, where the settings and the connections offer them.
    post('/api/nyx/test-model', async () => {
      const step = await checks.model()
      return { works: step.state === 'works', provider: splitRoute(await answeringRoute()).provider, words: step.words, ...(step.state === 'works' ? {} : { reason: step.words }) }
    }),
    post('/api/nyx/test-search', async () => {
      const trial = await trySearch(name => vault().resolve(name))
      keepSearch(trial)
      return { works: trial.works, with: trial.with, problems: trial.problems }
    }),
  ]
}
