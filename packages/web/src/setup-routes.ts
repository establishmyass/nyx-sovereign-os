/**
 * Setting her up in the app, one step at a time. Nothing counts as connected before a real call showed that it works:
 * a sentence from the AI model, a page from the search, a mail from the mailbox, her own answer at her address.
 * The same page later shows what works and what is missing.
 * @module @nyx-os/web/setup-routes
 */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { NyxAgentService } from '@nyx-os/agent'
import { qrSvg } from '@nyx-os/auth'
import { TelegramProblem, parseTelegramAllowlist, type NyxChannelsService, type TelegramPairing } from '@nyx-os/channels'
import type { AccountBook, NyxForgeService } from '@nyx-os/forge'
import { Slot, chosenDomain, publicAddress, type AbilityRegistry, type CredentialsVault, type Disposer, type NyxHttpServer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import { LASTING_PROBLEMS, findProviderPreset, splitRoute, type NyxLlmService } from '@nyx-os/llm'
import type { NyxMemoryService } from '@nyx-os/memory'
import type { NyxRouterService } from '@nyx-os/router'
import { SEARCH_SLOT, searchChoices, trySearch, trySearchKey, type SearchMaker, type SearchTrial } from '@nyx-os/slots'
import { connectModel, modelOptions } from './first-model.ts'
import { testDomain } from './app-routes.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { CHOICE_IDS, PROVIDER_TIERS, activePair, chooseModels, pinnedModel, dayCost, keyPage, readModelChoice, selectionEffort, tiersOf, type ModelChoiceId } from './model-choice.ts'
import { STEP_IDS, SetupRecord, judgeSearch, ownersAccounts, telegramMark, telegramWorks, tryAccounts, type CheckResult, type StepId } from './setup-record.ts'

/** `untried`: it is set, and nobody has tried it. `missing`: it isn't set up. */
type StepState = CheckResult['state'] | 'untried' | 'missing'

interface StepView {
  readonly id: StepId
  readonly state: StepState
  readonly words: string
  readonly at?: number
  /** What came back in the real call, to show that it is real. */
  readonly said?: string
}

/** The first words in Telegram. They show the owner that the way back works too. */
export const helloOnTelegram = (agentName: string): string => `${agentName} here. This works. Write to me here whenever you want, I answer only you.`

const heard = <T>(work: () => Promise<T>): Promise<T> => work().catch((error: unknown) => { throw error instanceof TelegramProblem ? new RequestError(error.message) : error })

export function registerSetupRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const settings = (): SettingsStore => kernel.require<SettingsStore>('settings')
  const vault = (): CredentialsVault => kernel.require<CredentialsVault>('vault')
  const llm = (): NyxLlmService => kernel.require<NyxLlmService>('llm')
  const router = (): NyxRouterService => kernel.require<NyxRouterService>('router')
  const memory = (): NyxMemoryService => kernel.require<NyxMemoryService>('memory')
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const accounts = (): AccountBook | undefined => kernel.get<NyxForgeService>('forge')?.accounts

  const record = new SetupRecord(settings, () => agent().listSessions(1).length > 0)
  const keep = (id: StepId, result: CheckResult, of: string): StepView => {
    const { state, words, at } = record.keep(id, result, of)
    return { id, state, words, at }
  }
  const isIntroduced = (): boolean => { const saved = record.read(); return saved.passed?.includes('you') === true || saved.isFinished === true || record.isOlder }

  /** The model that answers the owner now. */
  const answeringRoute = async (): Promise<string> => {
    const { primaryRoute, fallbackRoute } = router().resolveRolePlan('coordinator')
    return fallbackRoute !== undefined && await llm().missingKey(primaryRoute) !== undefined && await llm().missingKey(fallbackRoute) === undefined ? fallbackRoute : primaryRoute
  }
  const labelOf = (route: string): string => {
    const { provider } = splitRoute(route)
    return PROVIDER_TIERS.find(item => item.provider === provider)?.label ?? provider
  }
  const searchSlot = (): Slot<SearchMaker> => kernel.require<AbilityRegistry>('abilities').slot<SearchMaker>(SEARCH_SLOT) ?? new Slot({ id: SEARCH_SLOT, secret: () => undefined })
  const searchKeys = (): string[] => searchChoices(searchSlot().makers).map(item => item.name).filter(name => vault().has(name))
  const address = (): string => publicAddress(settings(), vault().resolve('NYX_PUBLIC_URL')) ?? ''
  const keepSearch = (trial: SearchTrial): StepView => keep('search', judgeSearch(trial, searchSlot().ready.length > 1), searchKeys().join())
  const telegramUsers = (): string[] => parseTelegramAllowlist(vault().resolve('TELEGRAM_ALLOWED_USER_IDS'))

  // ── Real calls ───────────────────────────────────────────────────────────
  const checks: Readonly<Record<StepId, () => Promise<StepView>>> = {
    async model() {
      if (await agent().isKeyMissing()) return view('model')
      const route = await answeringRoute()
      const trial = await llm().tryRoute(route)
      return trial.works
        ? { ...keep('model', { state: 'works', words: `${labelOf(route)} answers, and your key works.` }, route), said: trial.text }
        : keep('model', { state: 'broken', words: trial.problem.words }, route)
    },
    async search() { return keepSearch(await trySearch(searchSlot())) },
    async accounts() {
      const book = accounts()
      const all = ownersAccounts(book)
      if (book === undefined || all.length === 0) return view('accounts')
      return keep('accounts', await tryAccounts(book), all.map(item => item.id).join())
    },
    async telegram() {
      const token = vault().resolve('TELEGRAM_BOT_TOKEN')
      if (token === undefined || telegramUsers().length === 0) return view('telegram')
      try {
        const { bot } = await kernel.require<NyxChannelsService>('channels').pairTelegram(token)
        return keep('telegram', telegramWorks(bot), telegramMark(vault()))
      } catch (error) {
        return keep('telegram', { state: 'broken', words: error instanceof TelegramProblem ? error.message : String(error) }, telegramMark(vault()))
      }
    },
    async phone() {
      const domain = chosenDomain(settings())
      if (domain === undefined) return view('phone')
      const trial = await testDomain(domain)
      return keep('phone', trial.works
        ? { state: 'works', words: `Server reachable at ${domain}.` }
        : { state: 'broken', words: trial.reason ?? 'It didn\'t work.' }, domain)
    },
    async you() { return view('you') },
    async first() { return view('first') },
  }

  // ── What is known without a call ─────────────────────────────────────────
  async function view(id: StepId): Promise<StepView> {
    const last = record.read().checks?.[id]
    const known = (of: string, untried: string): StepView => last === undefined || last.of !== of
      ? { id, state: 'untried', words: untried }
      : { id, state: last.state, words: last.words, at: last.at }
    switch (id) {
      case 'model': {
        if (await agent().isKeyMissing()) return { id, state: 'missing', words: 'Without a model key Nyx can\'t think or answer.' }
        const route = await answeringRoute()
        const problem = llm().problemOf(route)
        // What went wrong in a chat since the last test counts more than the test.
        if (problem !== undefined && LASTING_PROBLEMS.has(problem.kind) && problem.at > (last?.at ?? 0)) return { id, state: 'broken', words: problem.words, at: problem.at }
        return known(route, `${labelOf(route)} is set, but not tried yet.`)
      }
      case 'search': {
        const slot = searchSlot()
        const { failing } = slot
        // The same here: she searches on with the next one, and the owner should know that theirs doesn't answer.
        if (failing !== undefined && failing.trouble.at > (last?.at ?? 0)) {
          const next = slot.ready.find(maker => maker !== failing.maker)
          return { id, state: 'broken', words: `${failing.trouble.words}${next === undefined ? '' : ` Trying ${next.name} instead.`}`, at: failing.trouble.at }
        }
        return known(searchKeys().join(), 'Not tried yet.')
      }
      case 'accounts': {
        const all = ownersAccounts(accounts())
        if (all.length === 0) return { id, state: 'missing', words: 'Without these connections Nyx can\'t see your day, your appointments or who waits for an answer.' }
        const problem = all.find(item => item.problem !== '')
        return problem === undefined ? known(all.map(item => item.id).join(), 'Connected, but not tried since.') : { id, state: 'broken', words: `${problem.address || problem.label}: ${problem.problem}` }
      }
      case 'telegram': {
        if (!vault().has('TELEGRAM_BOT_TOKEN')) return { id, state: 'missing', words: 'Send messages to Nyx in Telegram, even without the Nyx app.' }
        if (telegramUsers().length === 0) return { id, state: 'missing', words: 'Connect your Telegram account to the bot.' }
        return known(telegramMark(vault()), 'Connected, but not tried since.')
      }
      case 'phone': {
        const domain = chosenDomain(settings())
        if (domain !== undefined) return known(domain, `Server address is ${domain}, but not tried yet.`)
        const url = address()
        return url.startsWith('https:') ? { id, state: 'works', words: `Server reachable at ${url.replace(/^https:\/\//, '')}.` } : { id, state: 'missing', words: 'Set a server address to enable remote access.' }
      }
      case 'you': return isIntroduced() ? { id, state: 'works', words: memory().getPersona().ownerTitle === '' ? 'No preferred name set.' : `Preferred name: ${memory().getPersona().ownerTitle}.` } : { id, state: 'untried', words: 'Your preferred name.' }
      case 'first': return agent().listScheduledTasks().some(task => task.enabled && task.scheduleKind !== 'once') ? { id, state: 'works', words: 'A scheduled task is enabled.' } : { id, state: 'missing', words: 'Nothing comes by itself yet, like a brief in the morning.' }
    }
  }

  const readSetup = async (): Promise<object> => {
    const saved = record.read()
    const persona = memory().getPersona()
    const active = activePair(router(), llm())
    return {
      steps: await Promise.all(STEP_IDS.map(view)),
      passed: saved.passed ?? [],
      isFinished: saved.isFinished === true,
      you: { ownerTitle: persona.ownerTitle, agentName: persona.agentName, isChosen: isIntroduced() },
      model: {
        provider: active.provider,
        choice: readModelChoice(router()),
        dailyLimitUsd: router().dailySummary().dailyBudgetUsd,
        providers: PROVIDER_TIERS.filter(item => item.key !== undefined).map(({ provider, label, key, about, pay, fast }) => ({
          id: provider, label, key, about, pay: pay ?? '', page: keyPage(provider), dayUsd: dayCost(fast), configured: key !== undefined && vault().has(key),
        })),
      },
      search: searchChoices(searchSlot().makers).map(({ name, label, about = '', page = '' }) => ({ key: name, label, about, page, configured: vault().has(name) })),
      accounts: ownersAccounts(accounts()),
    }
  }

  // ── What an update took away, told once ──────────────────────────────────
  const toldAbout = (): readonly unknown[] => { const saved = settings().get('toldAbout'); return Array.isArray(saved) ? saved : [] }
  /** They were called `custom_morning_train`, and shown as "Morning train". */
  const plainName = (name: string): string => name.replace(/^custom_(.)/, (_all, first: string) => first.toUpperCase()).replaceAll('_', ' ')
  const untold = (): object | undefined => {
    const tools = toldAbout().includes('stopped-tools') ? [] : (kernel.get<NyxForgeService>('forge')?.toolsFromBefore() ?? []).map(tool => ({ ...tool, name: plainName(tool.name) }))
    if (tools.length > 0) return { step: '', kind: 'stopped-tools', words: tools.map(({ name }) => name).join(', '), tools }
    const helpers = settings().get('helpersFromHome')
    return toldAbout().includes('moved-helpers') || !Array.isArray(helpers) || helpers.length === 0 ? undefined : { step: '', kind: 'moved-helpers', words: helpers.join(', ') }
  }

  const get = (path: string, read: () => Promise<object>): Disposer => http.register({ kind: 'exact', method: 'GET', path, auth: 'required', handler: async (_req, res) => { await sendJson(res, read) } })
  const post = (path: string, run: (body: JsonBody) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 16_384))) },
  })
  /** The bots that wait for their owner to press Start. */
  let connecting = false
  interface Candidate {
    readonly pairing: TelegramPairing
    readonly token: string
    readonly previous: string
    readonly expiry: NodeJS.Timeout
    reading?: ReturnType<TelegramPairing['wait']>
    owner?: { readonly id: string, readonly name: string }
  }
  const pairings = new Map<string, Candidate>()
  const discard = (id: string, confirming = false): void => {
    const item = pairings.get(id)
    if (!item) return
    pairings.delete(id)
    clearTimeout(item.expiry)
    if (!confirming) item.pairing.release()
  }
  const pending = (id: string): Candidate => {
    const value = pairings.get(id)
    if (!value || value.pairing.isOver || value.previous !== telegramMark(vault())) {
      discard(id)
      throw new RequestError('This took too long, so the link no longer counts. Start again.')
    }
    return value
  }
  const pairingView = (id: string, pairing: TelegramPairing): object => ({ id, bot: pairing.bot, link: pairing.link, expiresInMs: Math.max(0, pairing.expiresAt - Date.now()), qr: qrSvg(pairing.link, 'QR code that opens the bot') })

  return [
    () => { for (const id of pairings.keys()) discard(id) },
    get('/api/setup', readSetup),
    get('/api/setup/models', async () => ({
      providers: modelOptions(llm()), active: await answeringRoute(),
      keyProviders: Object.fromEntries(PROVIDER_TIERS.filter(item => item.key).map(item => [item.key, item.provider])),
      first: !record.isOlder && record.read().isFinished !== true && await agent().isKeyMissing(),
    })),
    post('/api/setup/connect', async body => {
      if (connecting) throw new RequestError('A model check is already running.', 409)
      connecting = true
      try {
        const route = await connectModel(body, llm(), vault(), router())
        keep('model', { state: 'works', words: 'The model answered.' }, route)
        record.save({ isFinished: true })
        return { route }
      } finally { connecting = false }
    }),
    /** One line for the first screen: what the owner should look at, if anything. */
    get('/api/setup/notice', async () => {
      const saved = record.read()
      const steps = await Promise.all((['model', 'search', 'accounts', 'telegram'] as const).map(view))
      const broken = steps.find(step => step.state === 'broken' && (step.id !== 'search' || searchSlot().failing !== undefined) || step.id === 'model' && step.state === 'missing')
      if (broken !== undefined) return {
        notice: { step: broken.id, kind: broken.state, words: broken.words },
        first: broken.id === 'model' && broken.state === 'missing' && !saved.isFinished && !record.isOlder,
      }
      const change = untold()
      if (change !== undefined) return { notice: change }
      if (saved.isFinished === true || saved.isHidden === true) return { notice: null }
      return { notice: { step: '', kind: record.isOlder ? 'look' : 'open', words: '' } }
    }),
    post('/api/setup/check', async (body) => {
      const id = STEP_IDS.find(step => step === body.id)
      if (id === undefined) throw new RequestError('There is nothing like that to try.')
      return { step: await checks[id]() }
    }),
    post('/api/setup/you', (body) => {
      const title = text(body.ownerTitle).replace(/\s+/g, ' ')
      if (title.length > 40) throw new RequestError('Please use at most 40 characters.')
      if (title !== '') memory().updatePersona({ ownerTitle: title })
      record.pass('you')
      return {}
    }),
    /**
     * Try a key with a real call, and save it unless the provider refused it. An account without money or a provider
     * with a bad hour says nothing against the key.
     */
    post('/api/setup/key', async (body) => {
      const name = text(body.name)
      const value = text(body.value)
      const pair = tiersOf(router()).find(item => item.key === name)
      if (pair === undefined && !searchChoices(searchSlot().makers).some(item => item.name === name)) throw new RequestError('That key can\'t be set here.')
      if (value === '') throw new RequestError(name.endsWith('_URL') ? 'Write the address first.' : 'Paste the key first.')
      if (/\s/.test(value)) throw new RequestError('A key has no spaces in it. Copy it again.')
      if (name.endsWith('_URL') && !/^https?:\/\/[^\s/]+/.test(value)) throw new RequestError('An address starts with http:// or https://.')

      if (pair !== undefined) {
        const preset = findProviderPreset(pair.provider)
        if (!preset) throw new RequestError('Unknown provider.')
        const names = [...preset.apiKeyEnvs, ...(preset.baseUrlEnv ? [preset.baseUrlEnv] : [])]
        const snapshot = () => ({
          roles: router().listRoleRoutes(),
          credentials: names.map(key => [vault().listVaultKeys().includes(key), vault().resolve(key)]),
          configured: llm().listProviderStatuses().filter(item => item.configured).map(item => item.id),
        })
        const before = snapshot()
        const unchanged = (): void => {
          if (connecting || !isDeepStrictEqual(before, snapshot())) throw new RequestError('The destination changed. Refresh and check it again.', 409)
        }
        // Only a first connection via the legacy setup page can pick a preset. Settings
        // and key rotations must not overwrite a custom mix, even on an older client.
        const first = body.saveOnly !== true && !record.isOlder && !record.read().isFinished &&
          !before.configured.length && !before.roles.some(role => role.isByHand)
        const pinned = pinnedModel(router())
        const current = pinned && splitRoute(pinned.route).provider === pair.provider
        const route = current ? pinned.route : pair.fast
        const endpoint = await llm().resolveEndpoint(route, true)
        unchanged()
        if (body.recipient !== undefined && (text(body.recipient) === '' || URL.parse(endpoint.baseUrl)?.origin !== text(body.recipient))) {
          throw new RequestError('The destination changed. Refresh and check it again.', 409)
        }
        const effort = selectionEffort(route)
        const trial = await llm().tryRoute(route, { endpoint: { ...endpoint, apiKey: value }, ...(effort ? { effort } : {}) })
        if (!isDeepStrictEqual(endpoint, await llm().resolveEndpoint(route, true))) throw new RequestError('The destination changed. Refresh and check it again.', 409)
        unchanged()
        const clean = (words: string): string => vault().redact(words).replaceAll(value, '…')
        if (!trial.works && trial.problem.kind === 'refused-key') throw new RequestError(`${pair.label} refused the key. It may be mistyped, switched off, or from another provider.`)
        if (!trial.works && trial.problem.kind === 'other') {
          // Never echo arbitrary provider diagnostics. A project without tool access
          // can be identified on the first setup screen without saving a broken key.
          if (first && /may not use function calling/i.test(trial.problem.words)) {
            return { step: { state: 'broken', words: 'This project may not use function calling. Choose a project with tool access.' } }
          }
          throw new RequestError('No reply. Check the address and model ID.')
        }
        if (!trial.works && (!first || trial.problem.kind === 'budget' || trial.problem.kind === 'not-allowed')) throw new RequestError(clean(trial.problem.words))
        vault().setSecret(name, value)
        if (first) {
          const choice = readModelChoice(router())
          chooseModels(router(), pair, CHOICE_IDS.includes(choice as ModelChoiceId) ? choice as ModelChoiceId : 'mixed')
        }
        const active = router().resolveRolePlan('coordinator').primaryRoute
        if (!trial.works) return { step: keep('model', { state: 'broken', words: clean(trial.problem.words) }, active) }
        const words = `${pair.label} answers, and your key works.`
        return { step: first || active === route
          ? { ...keep('model', { state: 'works', words }, active), said: clean(trial.text) }
          : { state: 'works', words } }
      }
      const trial = await trySearchKey(searchSlot().makers, name, value)
      const isBusy = trial.problems.some(problem => /too many searches/.test(problem))
      if (!trial.works && !isBusy) throw new RequestError(trial.problems.join(' ') || 'It found nothing.')
      vault().setSecret(name, value)
      return { step: { ...keepSearch(trial), said: trial.found } }
    }),
    post('/api/setup/pass', (body) => {
      const id = STEP_IDS.find(step => step === body.id)
      if (id === undefined) throw new RequestError('There is no such step.')
      record.pass(id)
      return {}
    }),
    post('/api/setup/finish', () => { record.save({ isFinished: true }); return {} }),
    post('/api/setup/hide', (body) => {
      const kind = text(body.kind)
      if (kind === 'stopped-tools' || kind === 'moved-helpers') settings().set('toldAbout', [...new Set([...toldAbout(), kind])])
      else record.save({ isHidden: true })
      return {}
    }),

    /** Look whose token it is, and give the link that shows her which account belongs to the owner. */
    post('/api/setup/telegram', async (body) => {
      const token = text(body.token) || vault().resolve('TELEGRAM_BOT_TOKEN') || ''
      if (token === '') throw new RequestError('Paste the token first.')
      const previous = telegramMark(vault())
      const pairing = await heard(() => kernel.require<NyxChannelsService>('channels').pairTelegram(token))
      if (previous !== telegramMark(vault())) {
        pairing.release()
        throw new RequestError('This took too long, so the link no longer counts. Start again.')
      }
      for (const [id, { pairing: old }] of pairings) if (old.isOver || pairings.size >= 5) discard(id)
      const id = randomUUID()
      const expiry = setTimeout(() => discard(id), Math.max(0, pairing.expiresAt - Date.now())).unref()
      pairings.set(id, { pairing, token, previous, expiry })
      return pairingView(id, pairing)
    }),
    post('/api/setup/telegram/resume', body => {
      const id = text(body.id)
      return pairingView(id, pending(id).pairing)
    }),
    post('/api/setup/telegram/cancel', body => { discard(text(body.id)); return {} }),
    /** Scanning the private link identifies a candidate. A signed-in owner must still authorize that account. */
    post('/api/setup/telegram/wait', async (body) => {
      const id = text(body.id)
      const waiting = pending(id)
      if (!waiting.owner) {
        waiting.reading ??= heard(() => waiting.pairing.wait(20))
        try {
          const owner = await waiting.reading
          pending(id)
          if (owner) waiting.owner = owner
        } finally { delete waiting.reading }
      }
      return { step: null, owner: waiting.owner ?? null }
    }),
    post('/api/setup/telegram/confirm', async (body) => {
      const id = text(body.id)
      const { pairing, token, owner } = pending(id)
      if (!owner || owner.id !== text(body.account)) throw new RequestError('Check the Telegram account again.')
      for (const key of pairings.keys()) discard(key, key === id)
      const isSame = token === vault().resolve('TELEGRAM_BOT_TOKEN')
      // Another bot is a new connection, and there the owner decides in the app until they choose otherwise.
      if (!isSame) kernel.require<NyxChannelsService>('channels').setTelegramDecides({ questions: false, drafts: false })
      vault().setSecret('TELEGRAM_BOT_TOKEN', token)
      vault().setSecret('TELEGRAM_ALLOWED_USER_IDS', [...new Set([...(isSame ? telegramUsers() : []), owner.id])].join(','))
      const channels = kernel.require<NyxChannelsService>('channels')
      if (!isSame) channels.resetCheck('telegram')
      try {
        await channels.reconnect('telegram')
        const confirm = channels.noteReceived('telegram', owner.id)
        await heard(() => pairing.greet(owner, helloOnTelegram(memory().getPersona().agentName)))
        confirm()
      } finally { pairing.release() }
      return { step: keep('telegram', telegramWorks(pairing.bot), telegramMark(vault())) }
    }),

    // The same tests, where the settings and the connections offer them.
    post('/api/nyx/test-model', async () => {
      const step = await checks.model()
      return { works: step.state === 'works', provider: splitRoute(await answeringRoute()).provider, words: step.words, ...(step.state === 'works' ? {} : { reason: step.words }) }
    }),
    post('/api/nyx/test-search', async () => {
      const trial = await trySearch(searchSlot())
      keepSearch(trial)
      return { works: trial.works, with: trial.with, problems: trial.problems }
    }),
  ]
}
