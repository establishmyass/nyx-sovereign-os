/**
 * `nyx setup`: from nothing to a Nyx that answers, all in the terminal. The domain comes first, then the password with an
 * authenticator app, and then what she can use. Each part is tried for real before it counts, and saved at once.
 * @module @nyx-os/cli/setup
 */

import { lookup } from 'node:dns/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { MAIL_WAYS, SEARCH_MAKERS } from '@nyx-os/adapters'
import { isTimeZone } from '@nyx-os/agent'
import { AuthError, MIN_PASSWORD_LENGTH, NyxAuthService, describePasswordProblem, qrText } from '@nyx-os/auth'
import { AccountBook, NyxForgeService, PROVIDERS } from '@nyx-os/forge'
import { LocalWorkspace, openWorkspace } from '@nyx-os/workspace'
import { AbilityRegistry, CredentialsVault, DOMAIN_SETTING, NyxKernel, SettingsStore, Slot, chosenDomain, lookUpThrough, parseDomain, readWayOut } from '@nyx-os/kernel'
import { NyxLlmService } from '@nyx-os/llm'
import { NyxMemoryService } from '@nyx-os/memory'
import { NyxMeshService } from '@nyx-os/mesh'
import { NyxRouterService } from '@nyx-os/router'
import { AUTONOMY_PRESETS, DEFAULT_POLICY_GROUPS, readOwnChoices } from '@nyx-os/sentinel'
import { MAIL_SLOT, searchChoices, trySearchKey, type MailWay } from '@nyx-os/slots'
import { OUTSIDE_SETTING, PLUGIN_PICKS, PluginDesk, SetupRecord, activePair, chooseModels, dayCost, judgeSearch, keyPage, ownersAccounts, readModelChoice, thinksWith, tiersOf, tryAccounts, wordsForTrouble, type CheckResult } from '@nyx-os/web'
import { readDailyLimit } from './daily-limit.ts'
import { beginInstallTiming } from './install-timing.ts'
import { memoryPlaces } from './her-memory.ts'
import { Questions, SetupStopped, WentBack } from './setup-questions.ts'
import { GO_BACK, renderBanner, renderStepHeader, renderSummaryBox, style } from './setup-tui.ts'

const LONGEST_NAME = 40
/** The name in the example of the server's settings. It leads to nobody. */
const EXAMPLE_DOMAIN = 'agent.example.com'

/** Something in the command itself is wrong, and the words say what. */
export class SetupProblem extends Error {}

/** Where a name leads, or nothing while nobody knows it. */
const readAddresses = async (domain: string): Promise<string[]> => {
  const wayOut = readWayOut()
  return (wayOut === undefined ? lookup(domain, { all: true }).then(found => found.map(item => item.address)) : lookUpThrough(wayOut, domain)).catch(() => [])
}

/** The domain that the owner chose, or the one in the server's own settings. */
function herDomain(settings: SettingsStore, vault: CredentialsVault): string | undefined {
  const inEnv = /^https:\/\/(.+)$/.exec(vault.resolve('NYX_PUBLIC_URL') ?? '')?.[1]
  const domain = chosenDomain(settings) ?? (inEnv === undefined ? undefined : parseDomain(inEnv))
  return domain === EXAMPLE_DOMAIN ? undefined : domain
}

export interface SetupOptions {
  readonly homeDir: string
  /** Only the first domain setup on a fresh server. */
  readonly firstInstall?: boolean
  readonly installClock?: string
  /** Only this part, by its id, such as "model". */
  readonly part?: string
  /** The answer for that part, for a computer where nobody can be asked. Only the domain has one. */
  readonly value?: string
  readonly input?: NodeJS.ReadableStream
  readonly output?: NodeJS.WritableStream
  readonly env?: NodeJS.ProcessEnv
  /** Where a domain leads, by the internet's own books unless a test says otherwise. */
  readonly findAddresses?: (domain: string) => Promise<string[]>
  /** Cheaper password hashing, for tests. */
  readonly scryptCost?: number
}

interface Part {
  readonly id: string
  readonly title: string
  readonly about: string
  /** She isn't finished without it. */
  readonly isRequired?: boolean
  readonly now: () => string
  /** What the list says while there is nothing. */
  readonly without: string
  readonly run: () => Promise<void>
}

const APP_PASSWORDS: Readonly<Record<string, readonly string[]>> = {
  gmail: ['Turn on 2-Step Verification for your Google account.', 'Open https://myaccount.google.com/apppasswords and create an app password.'],
  icloud: ['Open https://account.apple.com and create an app-specific password under Sign-In and Security.'],
  yahoo: ['In your Yahoo account, create an app password under Security.'],
  fastmail: ['In Fastmail, create an app password for mail and calendars under Settings → Privacy & Security.'],
  other: ['The guide of your mail provider has the servers and says whether you need an app password.'],
}

/** The services that say whether she can be used at all. */
async function openHome({ homeDir, env = process.env, scryptCost, firstInstall, installClock }: Pick<SetupOptions, 'homeDir' | 'env' | 'scryptCost' | 'firstInstall' | 'installClock'>) {
  const state = join(homeDir, 'state')
  const fresh = firstInstall === true && env.NYX_DOMAIN_IN_APP === 'true' &&
    ![state, join(homeDir, 'settings.json'), join(homeDir, '.master.key'), join(homeDir, 'memory')].some(path => existsSync(path))
  const kernel = new NyxKernel()
  const vault = new CredentialsVault({ homeDir, env })
  const settings = new SettingsStore(join(homeDir, 'settings.json'))
  kernel.provide('vault', vault)
  kernel.provide('settings', settings)
  const abilities = new AbilityRegistry(settings, kernel)
  kernel.provide('abilities', abilities)
  const auth = await kernel.mount(new NyxAuthService({ dbPath: join(state, 'auth.sqlite'), firstInstall: fresh, ...(scryptCost === undefined ? {} : { scryptCost }) }))
  if (fresh && installClock) beginInstallTiming(homeDir, installClock)
  const llm = await kernel.mount(new NyxLlmService())
  const router = await kernel.mount(new NyxRouterService({ dbPath: join(state, 'router.sqlite'), dailyBudgetUsd: readDailyLimit(settings, vault) }))
  return { state, kernel, vault, settings, auth, llm, router }
}

/** Which AI model answers, also one that the owner added in the app. Empty without any. */
function herModel(router: NyxRouterService, llm: NyxLlmService): string {
  const usual = activePair(router, llm)
  return thinksWith(router, llm) || (llm.isProviderConfigured(usual.provider) ? usual.label : '')
}

/** What a server still needs before its owner can use her, in the owner's words. */
export async function missingParts(options: Pick<SetupOptions, 'homeDir' | 'env'>): Promise<string[]> {
  const { kernel, vault, settings, auth, llm, router } = await openHome(options)
  try {
    const { passed } = new SetupRecord(() => settings, () => false).read()
    const hasModel = herModel(router, llm) !== '' || passed?.includes('model') === true
    return [...(herDomain(settings, vault) === undefined ? ['a domain'] : []), ...(auth.isSetUp ? [] : ['a password']), ...(hasModel ? [] : ['an AI model'])]
  } finally {
    await kernel.shutdown()
  }
}

/** Ask for everything. Nyx herself has to rest meanwhile, because both would write the same settings. */
export async function runSetup(options: SetupOptions): Promise<void> {
  const { homeDir, env = process.env } = options
  const { state, kernel, vault, settings, auth, llm, router } = await openHome(options)
  // Without an owner nobody can have used her, even if she ran.
  const wasInUse = auth.isSetUp && existsSync(join(state, 'agent.sqlite'))
  /** On a server with her own web server, she gets a certificate for the domain by herself. */
  const isServer = env.NYX_DOMAIN_IN_APP === 'true'
  const agentName = vault.resolve('SOVEREIGN_AGENT_NAME')
  const ownerTitle = vault.resolve('SOVEREIGN_OWNER_TITLE')
  const memory = await kernel.mount(new NyxMemoryService({
    ...memoryPlaces(homeDir),
    initialPersona: {
      ...(agentName === undefined ? {} : { agentName }),
      ...(ownerTitle === undefined ? {} : { ownerTitle }),
    },
  }))
  const accounts = new AccountBook({ ways: new Slot<MailWay>({ id: MAIL_SLOT, secret: name => vault.resolve(name) }, MAIL_WAYS), settings, vault, workspace: new LocalWorkspace({ root: homeDir }), timeZone: () => { const known = settings.get('timeZone'); return isTimeZone(known) ? known : 'UTC' } })
  const forge = await kernel.mount(new NyxForgeService({
    dbPath: join(state, 'forge.sqlite'), registerTools: false,
    ...(env.NYX_WORKSPACE_DOOR?.trim() ? { workspace: openWorkspace({ root: env.NYX_WORKSPACE ?? homeDir, door: env.NYX_WORKSPACE_DOOR.trim() }, { watches: false }) } : {}),
  }))
  await kernel.mount(new NyxMeshService({ dbPath: join(state, 'mesh.sqlite'), registerTools: false }))
  const desk = new PluginDesk(() => forge, () => vault)
  const record = new SetupRecord(() => settings, () => wasInUse)
  const questions = new Questions(options.input ?? process.stdin, options.output ?? process.stdout)
  const steps = (lines: readonly string[]): void => { questions.card('How to get it', lines.map((line, index) => `${index + 1}. ${line}`)) }
  const report = ({ state, words }: CheckResult): void => { if (state === 'works') questions.good(words); else questions.bad(words) }
  const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
  const nowAsking = (): string => AUTONOMY_PRESETS.find(item => item.id === settings.get('autonomyPreset'))?.label
    ?? (settings.get(OUTSIDE_SETTING) === 'go' ? 'outgoing messages allowed' : 'approval before risky steps')

  const askKey = async (label: string, about = 'Enter to go back'): Promise<string> => {
    for (;;) {
      const key = await questions.askSecret(`${label} (${about})`)
      if (key === '' || (!/\s/.test(key) && key.length >= 8)) return key
      questions.bad('That does not look like a valid key. Paste it again without spaces.')
    }
  }

  async function setUpAddress(): Promise<void> {
    const current = herDomain(settings, vault)
    const address = vault.resolve('NYX_SERVER_ADDRESS') ?? ''
    if (isServer) {
      questions.card('Where you got the domain, add an A record', [
        'Host / Name : nyx, or another first part that you like',
        `Value / IP  : ${address || 'the IP address of this server, which its provider shows you'}`,
      ])
    }
    const question = current !== undefined ? isServer ? 'Your domain' : 'Your domain ("none" removes it)'
      : isServer ? 'Your domain, like nyx.example.com' : 'Your domain (Enter for none)'
    for (;;) {
      const answer = await questions.ask(question, current)
      if (!isServer && (answer === '' || answer.toLowerCase() === 'none')) {
        if (current !== undefined) settings.set(DOMAIN_SETTING, '')
        return
      }
      const domain = parseDomain(answer)
      if (domain === undefined) {
        questions.bad(answer === '' ? 'A domain is required. Ctrl-C leaves, and "nyx setup" goes on when you have one.' : 'Please type only the hostname, for example nyx.example.com.')
        continue
      }
      if (domain !== current && isServer) await checkRecord(domain, address)
      settings.set(DOMAIN_SETTING, domain)
      questions.good(`Server address is https://${domain}`)
      return
    }
  }

  /** Look whether the domain leads here already. The owner may go on before it does. */
  async function checkRecord(domain: string, address: string): Promise<void> {
    for (;;) {
      const found = await questions.spin(`Looking where ${domain} leads…`, () => (options.findAddresses ?? readAddresses)(domain))
      if (found.length > 0 && (address === '' || found.includes(address))) {
        questions.good(address === '' ? `${domain} leads to ${found[0]}.` : `${domain} leads to this server.`)
        return
      }
      questions.bad(found.length === 0
        ? `${domain} leads nowhere yet. A new record can take a few minutes.`
        : `${domain} leads to ${found[0]}, but this server has ${address}. Look at your A record.`)
      if (!await questions.askYes('Look again?')) {
        questions.tell('The server will request a TLS certificate when the domain points here.')
        return
      }
    }
  }

  async function setUpPassword(): Promise<void> {
    if (auth.isSetUp) {
      questions.good('Your password and your authenticator app are set. Change them in the app under Settings, or start over with: nyx auth reset')
      return
    }
    const password = await askPassword()
    while (!await addAuthenticator(password)) questions.bad('That took too long, so here is a new QR code.')
    if (record.read().passed?.includes('you') !== true && !record.isOlder) await askName()
  }

  async function askPassword(): Promise<string> {
    for (;;) {
      const first = await questions.askHidden(`Choose a password, at least ${MIN_PASSWORD_LENGTH} characters`)
      if (first === GO_BACK) {
        if (questions.canGoBack) throw new WentBack()
        continue
      }
      const problem = first === '' ? 'A password is required. Ctrl-C leaves, and "nyx setup" goes on later.' : describePasswordProblem(first)
      if (problem !== undefined) { questions.bad(problem); continue }
      const second = await questions.askHidden('The same password again')
      if (second === first) return first
      if (second !== GO_BACK) questions.bad('These two are not the same. Please try again.')
    }
  }

  /** Show the QR code until the app and she agree. False when the owner took longer than the code counts. */
  async function addAuthenticator(password: string): Promise<boolean> {
    const offer = auth.beginLocalSetup()
    // The words stand above the picture, so that both are in sight in a small window.
    questions.say('')
    questions.tell('Scan this with an authenticator app, such as Google Authenticator, Aegis or 1Password, or type the key into it.', 'fg')
    questions.say(`  Secret : ${offer.secret}\n${qrText(offer.uri)}`)
    for (;;) {
      const code = await questions.ask('The six digits that the app shows now')
      if (code === '') continue
      try {
        const codes = await questions.spin('Checking…', () => auth.completeLocalSetup({ draftId: offer.draftId, password, code }))
        questions.good('Your password and your authenticator app work.')
        questions.tell('If you lose your phone, one of these codes gets you in. Each works once, and they are never shown again.', 'fg')
        const across = questions.columns < 50 ? 1 : 2
        questions.card('Save these recovery codes', codes.flatMap((_, at) => at % across === 0 ? [codes.slice(at, at + across).join('   ')] : []), 'amber')
        await questions.ask('Press Enter when you have saved them')
        return true
      } catch (error) {
        if (error instanceof AuthError && error.code === 'expired') return false
        if (!(error instanceof AuthError)) throw error
        questions.bad(error.message)
      }
    }
  }

  async function askName(): Promise<void> {
    const name = await questions.ask('What should Nyx call you? (Enter to leave it out)')
    // Somebody pasted a key here once.
    if (name.length > LONGEST_NAME || /^sk-\S{8,}|\p{Cc}/u.test(name)) questions.bad('That does not look like a name. You can set it in the app.')
    else if (name !== '') memory.updatePersona({ ownerTitle: name })
    record.pass('you')
  }

  async function setUpModel(): Promise<void> {
    for (;;) {
      const now = herModel(router, llm)
      const ready = tiersOf(router).filter(item => item.key !== undefined)
      const pair = await questions.select(
        ready,
        item => ({
          label: item.label.padEnd(14),
          badge: `~$${dayCost(item.fast).toFixed(2)} a day`,
          hint: item.about ?? '',
        }),
        'Choose an AI provider',
        now === '' ? { skipLabel: 'Go on without an AI model for now' } : { startsAt: 'skip', skipLabel: `Keep it as it is (${now})` },
      )
      if (pair?.key === undefined) {
        if (now === '') record.pass('model')
        return
      }
      const roles = router.listRoleRoutes()
      const current = roles.find(entry => entry.role === 'coordinator')
      // Rotating a key must never change a manual route, the effort or the owner's routing strategy.
      const keep = current?.primaryRoute.startsWith(`${pair.provider}/`) && (now !== '' || current.isByHand) ? current : undefined
      const route = keep?.primaryRoute ?? pair.fast
      const effort = keep?.effort ?? (route === 'deepseek/deepseek-flash' || route === 'google/gemini-4-neon' ? 'max' : '')
      const strategy = now === '' || roles.some(entry => entry.isByHand) ? 'custom' : readModelChoice(router)
      const endpoint = await llm.resolveEndpoint(route, true)
      const recipient = new URL(endpoint.baseUrl).origin
      steps([`Open ${keyPage(pair.provider)} and sign in.`, ...(pair.pay === undefined ? [] : [pair.pay]), 'Create an API key and paste it below. It is stored encrypted.'])
      questions.tell(`One short test of ${route} at ${recipient} may cost money. No chats or memories are sent.`)
      if (keep) questions.tell('Your model settings will stay the same.')
      else if (strategy === 'custom') questions.tell('This model will handle all roles without fallback.')
      else questions.tell(`Your ${strategy} model strategy will stay in place.`)
      for (;;) {
        const key = await askKey(`${pair.label} API key`)
        if (key === '') break
        const trial = await questions.spin(`Testing ${pair.label} API key…`, () => llm.tryRoute(route, { endpoint: { ...endpoint, apiKey: key }, ...(effort ? { effort } : {}) }))
        if (!trial.works) {
          if (trial.problem.kind === 'refused-key' || trial.problem.kind === 'not-allowed') {
            questions.bad(`${pair.label} refuses this key. Copy it again.`)
            continue
          }
          questions.bad(trial.problem.kind === 'other' ? 'No reply. Check the address and model ID.' : trial.problem.words)
          questions.bad('Nothing was saved. Try again when the model is available.')
          return
        }
        if (JSON.stringify(roles) !== JSON.stringify(router.listRoleRoutes()) || (await llm.resolveEndpoint(route, true)).baseUrl !== endpoint.baseUrl) {
          questions.bad('The destination changed. Check it again.')
          return
        }
        const previous = vault.listVaultKeys().includes(pair.key) ? vault.resolve(pair.key) : undefined
        try {
          vault.setSecret(pair.key, key)
          if (!keep) {
            if (strategy === 'custom') router.useOnly(route, effort)
            else chooseModels(router, pair, strategy)
          }
        } catch (error) {
          if (previous === undefined) vault.deleteSecret(pair.key)
          else vault.setSecret(pair.key, previous)
          throw error
        }
        report(record.keep('model', { state: 'works', words: `${pair.label} answers, and your key works.` }, router.resolveRolePlan('coordinator').primaryRoute))
        await setLimit()
        return
      }
    }
  }

  async function setLimit(): Promise<void> {
    questions.tell('If you like, set a limit for each day. Without one, spending is unlimited.')
    for (;;) {
      const answer = await questions.ask('Dollars per day, 0 for no limit', String(readDailyLimit(settings, vault)))
      const usd = Number(answer.replace(/^\$/, '').replace(',', '.'))
      if (Number.isFinite(usd) && usd >= 0 && usd <= 10_000) { settings.set('dailyLimitUsd', usd); router.setDailyBudget(usd); return }
      questions.bad('Please type a number, for example 10.')
    }
  }

  async function setUpSearch(): Promise<void> {
    for (;;) {
      const service = await questions.select(
        searchChoices(SEARCH_MAKERS),
        item => ({ label: item.label.padEnd(24), hint: item.about ?? '' }),
        'Add a search service? Keenable already works without a key',
        { startsAt: 'skip', skipLabel: 'Go on without one' },
      )
      if (service === undefined) return
      const isAddress = service.page === undefined
      steps(isAddress ? ['Its settings must allow the format "json".', 'Write its address here, the way that this computer reaches it.'] : [`Open ${service.page} and create an API key.`, 'Paste the key below. It is stored encrypted.'])
      for (;;) {
        const value = isAddress ? await questions.ask('Address, like http://192.168.1.20:8888 (Enter to go back)') : await askKey(`${service.label} key`)
        if (value === '') break
        if (isAddress && !/^https?:\/\/[^\s/]+/.test(value)) { questions.bad('An address starts with http:// or https://.'); continue }
        const trial = await questions.spin(`Testing ${service.label}…`, () => trySearchKey(SEARCH_MAKERS, service.name, value))
        if (!trial.works) {
          questions.bad(trial.problems.join(' ') || 'It found nothing.')
          continue
        }
        vault.setSecret(service.name, value)
        report(record.keep('search', judgeSearch(trial, true), searchChoices(SEARCH_MAKERS).map(item => item.name).filter(name => vault.has(name)).join()))
        if (trial.found !== '') questions.tell(`First result: ${trial.found}`)
        return
      }
    }
  }

  async function setUpAsking(): Promise<void> {
    const saved = AUTONOMY_PRESETS.findIndex(item => item.id === settings.get('autonomyPreset'))
    const chosen = await questions.select(
      AUTONOMY_PRESETS,
      ({ label, summary, warning }, index) => ({ label: label.padEnd(16), hint: summary, ...(index === saved ? { badge: 'now' } : {}), ...(warning === undefined ? {} : { warning }) }),
      'What can Nyx do without approval?',
      { startsAt: Math.max(0, saved), skipLabel: `Keep it as it is (${nowAsking()})` },
    )
    if (chosen === undefined) return
    settings.set('autonomyPreset', chosen.id)
    settings.set(OUTSIDE_SETTING, chosen.id === 'turbo' || chosen.id === 'full-access' ? 'go' : 'ask')
    questions.good(`${chosen.label}: from now on.`)
    if (chosen.warning !== undefined) questions.bad(chosen.warning)
    // What the owner decided for one kind of step counts more than any of the four, so they hear that it still does.
    const own = readOwnChoices(settings.get('policy'))
    for (const [choice, words] of [['deny', 'Never'], ['ask', 'Ask'], ['allow', 'Always']] as const) {
      const groups = DEFAULT_POLICY_GROUPS.filter(item => own[item.id] === choice)
      if (groups.length > 0) questions.tell(`Your own choice stays. ${words}: ${groups.map(item => item.label).join('; ')}.`)
    }
  }

  async function setUpAccounts(): Promise<void> {
    for (;;) {
      const provider = await questions.select(
        [...PROVIDERS.filter(item => item.signIn === undefined && item.isForHer !== true), { id: 'link', label: 'Calendar link' }],
        item => ({
          label: item.label.padEnd(16),
          hint: item.id === 'link' ? 'A private link that only reads, such as the one of Google Calendar' : item.id === 'gmail' ? 'With an app password' : 'Mail and calendar',
        }),
        ownersAccounts(accounts).length === 0 ? 'Connect your mail or calendar?' : 'Connect another mail or calendar?',
        { startsAt: 'skip', skipLabel: ownersAccounts(accounts).length === 0 ? 'Not now' : 'That is all' },
      )
      if (provider === undefined) return
      try {
        if (provider.id === 'link') {
          const link = await questions.askSecret('The private link (Enter to go back)')
          if (link === '') continue
          await questions.spin('Reading the calendar…', () => accounts.add({ provider: 'link', link }))
        } else {
          steps(APP_PASSWORDS[provider.id] ?? [])
          const address = await questions.ask('Your mail address (Enter to go back)')
          if (address === '') continue
          const password = await questions.askSecret('App password (Enter to go back)')
          if (password === '') continue
          const hosts = provider.id === 'other' ? {
            imapHost: await questions.ask('IMAP host', `imap.${address.split('@')[1] ?? ''}`),
            smtpHost: await questions.ask('SMTP host', `smtp.${address.split('@')[1] ?? ''}`),
            caldav: await questions.ask('CalDAV address (Enter for none)'),
          } : {}
          await questions.spin('Signing in…', () => accounts.add({ provider: provider.id, address, password, ...hosts }))
        }
        report(record.keep('accounts', await tryAccounts(accounts), ownersAccounts(accounts).map(item => item.id).join()))
      } catch (error) {
        if (error instanceof SetupStopped) throw error
        questions.bad(reasonOf(error))
      }
    }
  }

  async function setUpPlugins(): Promise<void> {
    for (;;) {
      const other = { id: '', name: 'Another one', about: 'The address or the command from its guide' }
      const line = await questions.select(
        [...PLUGIN_PICKS.filter(item => item.how === 'token'), other],
        item => ({ label: item.name.padEnd(20), hint: item.about }),
        forge.listMcpServers().length === 0 ? 'Connect a plugin?' : 'Connect another plugin?',
        { startsAt: 'skip', skipLabel: forge.listMcpServers().length === 0 ? 'Not now' : 'That is all' },
      )
      if (line === undefined) return
      const pick = PLUGIN_PICKS.find(item => item.id === line.id)
      let wanted: Record<string, unknown>
      if (pick === undefined) {
        const pasted = await questions.ask('Address or command, in one line (Enter to go back)')
        if (pasted === '') continue
        wanted = { pasted, token: await questions.askSecret('Token, if needed (Enter for none)') }
      } else {
        steps([`Open ${pick.page} and sign in.`, ...pick.steps ?? []])
        const token = await askKey(`${pick.name} token`)
        if (token === '') continue
        wanted = { pick: pick.id, token }
      }
      try {
        await addPlugin(wanted)
      } catch (error) {
        if (error instanceof SetupStopped) throw error
        questions.bad(wordsForTrouble(error, pick?.name ?? 'This plugin'))
      }
    }
  }

  async function addPlugin(wanted: Record<string, unknown>): Promise<void> {
    const answer = await questions.spin('Connecting…', () => desk.add(wanted))
    if (answer.asks !== undefined) {
      const values: Record<string, string> = {}
      for (const { name, example, isKey, mayBeEmpty } of answer.asks) {
        const about = mayBeEmpty ? 'Enter leaves it empty' : 'Enter to go back'
        const value = isKey ? await askKey(name, about) : await questions.ask(`${name}${example === '' ? '' : `, like ${example}`} (${about})`)
        if (value === '' && !mayBeEmpty) return
        values[name] = value
      }
      await addPlugin({ ...wanted, values })
    } else if (answer.sure !== undefined) {
      questions.card('A program of somebody else', [answer.sure], 'amber')
      if (!await questions.askYes('Do you trust this program?', false)) return
      const place = answer.needsHome === true ? { isBesideHer: await questions.askYes('May it reach your home network? It can then also reach storage for memory and keys', false) } : {}
      await addPlugin({ ...wanted, isSure: true, ...place })
    } else if (answer.plugin !== undefined) {
      const { name, tools } = answer.plugin
      report({ state: 'works', words: `${name} is connected, with ${tools.length === 1 ? '1 tool' : `${tools.length} tools`}.` })
    }
  }

  const parts: readonly Part[] = [
    {
      id: 'domain', title: 'Domain', isRequired: isServer, run: setUpAddress,
      about: isServer ? 'Use your domain to reach the server securely from a browser or phone.' : 'Use a domain for remote access. Without one, access is limited to this computer.',
      now: () => herDomain(settings, vault) ?? '', without: isServer ? 'missing' : 'only this computer',
    },
    {
      id: 'password', title: 'Password', isRequired: true, run: setUpPassword,
      about: 'Every device signs in with your password and a code from an authenticator app.',
      now: () => auth.isSetUp ? 'set, with an authenticator app' : '', without: 'missing',
    },
    {
      id: 'model', title: 'AI model', isRequired: true, run: setUpModel,
      about: 'Connect a model with your own API key. Nyx tests the key before saving it.',
      now: () => herModel(router, llm), without: 'none, so Nyx can\'t answer yet',
    },
    {
      id: 'search', title: 'Web search', run: setUpSearch,
      about: 'For news, prices and everything else that changes.',
      now: () => searchChoices(SEARCH_MAKERS).filter(item => vault.has(item.name)).map(item => item.label).join(', '), without: 'Keenable, without a key',
    },
    {
      id: 'autonomy', title: 'Permissions', run: setUpAsking,
      about: 'You can change it at any time, also for each kind of step in the app.',
      now: () => AUTONOMY_PRESETS.find(item => item.id === settings.get('autonomyPreset'))?.label ?? (settings.get(OUTSIDE_SETTING) === 'go' ? nowAsking() : ''), without: nowAsking(),
    },
    {
      id: 'mail', title: 'Mail and calendar', run: setUpAccounts,
      about: 'Nyx can summarize incoming mail and draft replies.',
      now: () => ownersAccounts(accounts).map(item => item.address || item.label).join(', '), without: 'not connected',
    },
    {
      id: 'plugins', title: 'Plugins', run: setUpPlugins,
      about: 'Tools of services that you use.',
      now: () => forge.listMcpServers().map(item => item.config.label ?? item.name).join(', '), without: 'none',
    },
  ]
  /** The AI model may be left out, but only by saying so. */
  const isDone = (part: Part): boolean => part.now() !== '' || (part.id === 'model' && record.read().passed?.includes('model') === true)

  /** Run one part. Going back ends it, and the answer says so. */
  const setUp = async (part: Part, header: string): Promise<boolean> => {
    questions.say(header)
    questions.tell(part.about)
    try {
      await part.run()
      return true
    } catch (error) {
      if (error instanceof WentBack) return false
      throw error
    }
  }
  const titleOf = (part: Part): string => `\n${style('▸', 'cyan', questions.color)} ${style(part.title, 'bold', questions.color)}`

  /** The way through the parts, one after the other. */
  async function walk(all: readonly Part[]): Promise<void> {
    // Nobody types a password twice, so going back passes that one by.
    const before = (at: number): number => all.findLastIndex((part, index) => index < at && !(part.id === 'password' && isDone(part)))
    for (let at = 0; at < all.length;) {
      const part = all[at] as Part
      questions.canGoBack = before(at) >= 0
      if (await setUp(part, renderStepHeader(parts.indexOf(part) + 1, parts.length, part.title, questions.color, questions.columns))) at += 1
      else at = Math.max(0, before(at))
    }
  }

  try {
    if (options.part !== undefined) {
      const part = parts.find(item => item.id === options.part)
      if (part === undefined) throw new SetupProblem(`There is no part "${options.part}". The parts are: ${parts.map(item => item.id).join(', ')}.`)
      if (options.value !== undefined) {
        const domain = part.id === 'domain' ? parseDomain(options.value) : undefined
        if (domain === undefined) throw new SetupProblem(part.id === 'domain' ? 'Write only the name, for example nyx.example.com.' : 'Only the domain can be given like this. Everything else is asked, so that no key stands in the list of your commands.')
        settings.set(DOMAIN_SETTING, domain)
        questions.good(`Domain: ${domain}.`)
        return
      }
      questions.canGoBack = true
      await setUp(part, titleOf(part))
      return
    }

    questions.say(renderBanner('NYX', 'Server setup. Ctrl-C exits and keeps saved settings.', questions.color, questions.columns))
    const isFirst = record.read().isFinished !== true && !record.isOlder
    await walk(parts.filter(part => !isDone(part) && (isFirst || part.isRequired === true)))
    for (;;) {
      questions.say(renderSummaryBox(parts.map(item => ({ label: item.title, value: item.now() || item.without, configured: item.now() !== '' })), questions.color, questions.columns))
      questions.canGoBack = false
      const part = await questions.select(parts, item => ({ label: item.title }), 'Change something, or finish', { startsAt: 'skip', skipLabel: 'Finish' })
      if (part === undefined) break
      questions.canGoBack = true
      await setUp(part, titleOf(part))
    }
    record.save({ isFinished: true })
  } finally {
    questions.close()
    await kernel.shutdown()
  }
}
