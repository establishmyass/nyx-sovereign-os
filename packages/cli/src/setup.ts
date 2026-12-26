/**
 * `nyx setup`: Hermes-inspired interactive terminal setup wizard.
 * Configures domain + HTTPS, owner password + TOTP QR right in the terminal,
 * AI model, search, Sentinel autonomy tier, and optional integrations — with
 * live verification and clean non-TTY fallback for automated tests.
 * @module @nyx-os/cli/setup
 */

import { lookup } from 'node:dns/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { Writable } from 'node:stream'
import { MAIL_WAYS, SEARCH_MAKERS } from '@nyx-os/adapters'
import { isTimeZone } from '@nyx-os/agent'
import { NyxAuthService, describePasswordProblem, qrText } from '@nyx-os/auth'
import { AccountBook, NyxForgeService, PROVIDERS } from '@nyx-os/forge'
import { LocalWorkspace, openWorkspace } from '@nyx-os/workspace'
import { AbilityRegistry, CredentialsVault, DOMAIN_SETTING, NyxKernel, SettingsStore, Slot, chosenDomain, lookUpThrough, parseDomain, readWayOut } from '@nyx-os/kernel'
import { NyxLlmService } from '@nyx-os/llm'
import { NyxMemoryService } from '@nyx-os/memory'
import { NyxMeshService } from '@nyx-os/mesh'
import { NyxRouterService } from '@nyx-os/router'
import { AUTONOMY_PRESETS } from '@nyx-os/sentinel'
import { MAIL_SLOT, searchChoices, trySearchKey, type MailWay } from '@nyx-os/slots'
import { CHOICE_IDS, OUTSIDE_CHOICES, OUTSIDE_SETTING, PLUGIN_PICKS, PROVIDER_TIERS, PluginDesk, SetupRecord, activePair, chooseModels, dayCost, judgeSearch, keyPage, ownersAccounts, readModelChoice, tryAccounts, wordsForTrouble, type CheckResult } from '@nyx-os/web'
import { memoryPlaces } from './her-memory.ts'
import {
  interactiveConfirm,
  interactiveSelect,
  readMaskedLine,
  renderBanner,
  renderCard,
  renderStepHeader,
  renderSummaryBox,
  style,
  useAnsiColor,
  withSpinner,
  type TuiSelectOption,
} from './setup-tui.ts'

const LONGEST_NAME = 40

/** The owner left before the end. */
export class SetupStopped extends Error {
  constructor() {
    super('Stopped. What worked before is saved. Go on at any time with: nyx setup')
  }
}

/** Interactive prompt engine: rich TTY controls (arrow keys, masked dots, toggle pills) with non-TTY readline fallback. */
class Questions {
  private readonly lines: string[] = []
  private readonly input: NodeJS.ReadableStream
  private readonly output: NodeJS.WritableStream
  private reader: Interface | undefined
  readonly isTerminal: boolean
  readonly color: boolean
  private waiting: { answer: (line: string) => void, stop: (reason: Error) => void } | undefined
  private isClosed = false
  private isHidden = false

  constructor(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
    this.input = input
    this.output = output
    this.isTerminal = (input as NodeJS.ReadStream).isTTY === true && (output as NodeJS.WriteStream).isTTY === true
    this.color = useAnsiColor(output)
    if (!this.isTerminal) {
      this.ensureReader()
    }
  }

  private ensureReader(): Interface {
    if (this.reader !== undefined) return this.reader
    const screen = new Writable({
      write: (chunk, _encoding, done) => {
        if (!this.isHidden) this.output.write(chunk as Buffer)
        done()
      },
    })
    const rl = createInterface({ input: this.input, output: screen, terminal: this.isTerminal, historySize: 0 })
    rl.on('line', (line) => {
      const { waiting } = this
      this.waiting = undefined
      if (waiting === undefined) this.lines.push(line)
      else waiting.answer(line)
    })
    rl.on('close', () => {
      if (this.reader !== rl) return
      this.isClosed = true
      this.waiting?.stop(new SetupStopped())
    })
    this.reader = rl
    return rl
  }

  /** Temporarily release readline on TTY so raw-mode TUI controls own stdin cleanly. */
  private async runRawTui<T>(work: () => Promise<T>): Promise<T> {
    if (this.reader !== undefined) {
      const old = this.reader
      this.reader = undefined
      old.close()
    }
    try {
      return await work()
    } catch (error) {
      if (error instanceof Error && error.message === 'Setup cancelled by user.') {
        throw new SetupStopped()
      }
      throw error
    }
  }

  title(text: string): void {
    this.say(this.color ? `\n${style('▸', 'cyan', true)} ${style(text, 'bold', true)}` : `\n${text}`)
  }

  say(text: string): void {
    this.output.write(`${text}\n`)
  }

  private next(prompt: string): Promise<string> {
    const ready = this.lines.shift()
    if (ready !== undefined) {
      this.output.write(prompt)
      return Promise.resolve(ready)
    }
    if (this.isClosed) return Promise.reject(new SetupStopped())
    const rl = this.ensureReader()
    return new Promise((answer, stop) => {
      this.waiting = { answer, stop }
      rl.setPrompt(prompt)
      rl.prompt()
    })
  }

  async ask(question: string, usual = ''): Promise<string> {
    const prefix = this.color ? `${style('▸', 'cyan', true)} ` : ''
    const prompt = usual === ''
      ? `${prefix}${question}: `
      : `${prefix}${question} ${style(`[${usual}]`, 'muted', this.color)}: `
    const answer = (await this.next(prompt)).trim()
    if (!this.isTerminal) this.output.write('\n')
    return answer === '' ? usual : answer
  }

  /** Like `ask`, but what the owner types or pastes never appears in plaintext. */
  async askSecret(question: string): Promise<string> {
    if (this.isTerminal) {
      return await this.runRawTui(() => readMaskedLine(this.input, this.output, question))
    }
    this.output.write(`${question}: `)
    this.isHidden = true
    try {
      return (await this.next('')).trim()
    } finally {
      this.isHidden = false
      this.output.write('\n')
    }
  }

  async askYes(question: string, usual = true): Promise<boolean> {
    if (this.isTerminal) {
      return await this.runRawTui(() => interactiveConfirm(this.input, this.output, question, usual))
    }
    for (;;) {
      const answer = (await this.ask(`${question} [${usual ? 'Y/n' : 'y/N'}]`)).toLowerCase()
      if (answer === '') return usual
      if (answer === 'y' || answer === 'yes') return true
      if (answer === 'n' || answer === 'no') return false
      this.say('Please type y or n.')
    }
  }

  /** Interactive arrow-key selector on TTY, numbered selector on non-TTY. */
  async select<T>(
    options: readonly T[],
    toOption: (option: T, index: number) => Omit<TuiSelectOption<string>, 'value'>,
    question: string,
    config: { readonly initialIndex?: number, readonly allowSkip?: boolean, readonly skipLabel?: string } = {},
  ): Promise<T | undefined> {
    const allowSkip = config.allowSkip ?? true
    if (this.isTerminal) {
      const tuiOptions: TuiSelectOption<string>[] = options.map((opt, idx) => ({
        ...toOption(opt, idx),
        value: String(idx),
      }))
      const picked = await this.runRawTui(() =>
        interactiveSelect(this.input, this.output, question, tuiOptions, {
          initialIndex: config.initialIndex ?? 0,
          allowSkip,
          ...(config.skipLabel === undefined ? {} : { skipLabel: config.skipLabel }),
        }),
      )
      if (picked === undefined) return undefined
      return options[Number(picked)]
    }

    // Non-TTY deterministic fallback
    this.say(`\n${options.map((option, index) => {
      const meta = toOption(option, index)
      const badge = meta.badge ? ` [${meta.badge}]` : ''
      const hint = meta.hint ? `  ${meta.hint}` : ''
      return `  ${index + 1}. ${meta.label}${badge}${hint}`
    }).join('\n')}\n`)
    for (;;) {
      const answer = await this.ask(question)
      if (answer === '' && allowSkip) return undefined
      if (answer === '' && !allowSkip) return options[config.initialIndex ?? 0]
      const chosen = /^\d+$/.test(answer) ? options[Number(answer) - 1] : undefined
      if (chosen !== undefined) return chosen
      this.say(`Please type a number from 1 to ${options.length}${allowSkip ? ', or press Enter' : ''}.`)
    }
  }

  async spin<T>(label: string, work: () => Promise<T>): Promise<T> {
    return await withSpinner(this.output, label, work)
  }

  close(): void {
    const old = this.reader
    this.reader = undefined
    old?.close()
  }
}

/** Where a name leads, or nothing while nobody knows it. */
const readAddresses = async (domain: string): Promise<string[]> => {
  const wayOut = readWayOut()
  return (wayOut === undefined ? lookup(domain, { all: true }).then(found => found.map(item => item.address)) : lookUpThrough(wayOut, domain, { isHerOwn: true })).catch(() => [])
}

async function askDomain(
  questions: Questions,
  current: string | undefined,
  serverAddress: string,
  findAddresses: (domain: string) => Promise<string[]> = readAddresses,
): Promise<string> {
  questions.say(renderCard('DNS Setup (A Record)', [
    `Point your domain's A record to this server so HTTPS activates automatically:`,
    `  Host / Name : nyx (or your chosen subdomain)`,
    `  Value / IP  : ${serverAddress || 'your server public IP address'}`,
  ], 'border', questions.color))

  for (;;) {
    const answer = await questions.ask(
      current === undefined ? 'Your domain (e.g. nyx.example.com, Enter to skip)' : 'Your domain ("none" removes it)',
      current,
    )
    if (answer === '' || answer.toLowerCase() === 'none') return ''
    const domain = parseDomain(answer)
    if (domain === undefined) {
      questions.say(style('! Please type only the hostname, for example nyx.example.com.', 'crimson', questions.color))
      continue
    }
    if (domain === current) return domain
    for (;;) {
      const found = await questions.spin(`Checking DNS for ${domain}…`, () => findAddresses(domain))
      if (found.length > 0 && (serverAddress === '' || found.includes(serverAddress))) {
        questions.say(style(
          serverAddress === ''
            ? `✓ ${domain} resolves to ${found[0]}.`
            : `✓ ${domain} resolves to this server (${serverAddress}).`,
          'mint',
          questions.color,
        ))
        return domain
      }
      questions.say(style(
        found.length === 0
          ? `! ${domain} has no DNS A record yet (new records can take a few minutes).`
          : `! ${domain} leads to ${found[0]}, but this server has ${serverAddress}. Check your A record.`,
        'amber',
        questions.color,
      ))
      if (!await questions.askYes('Check DNS again?', true)) {
        questions.say(style(`✓ Saved ${domain}. HTTPS will activate automatically once DNS points here.`, 'mint', questions.color))
        return domain
      }
    }
  }
}

export interface SetupOptions {
  readonly homeDir: string
  readonly input?: NodeJS.ReadableStream
  readonly output?: NodeJS.WritableStream
  readonly env?: NodeJS.ProcessEnv
  /** Where a domain leads, by the internet's own books unless a test says otherwise. */
  readonly findAddresses?: (domain: string) => Promise<string[]>
  /** Optional scrypt cost override for fast unit tests. Production uses DEFAULT_SCRYPT_COST. */
  readonly scryptCost?: number
}

interface Part {
  readonly id: string
  readonly title: string
  readonly about: readonly string[]
  readonly now: () => string
  readonly run: () => Promise<void>
}

const APP_PASSWORDS: Readonly<Record<string, readonly string[]>> = {
  gmail: ['Turn on 2-Step Verification for your Google account.', 'Open https://myaccount.google.com/apppasswords and create an app password.'],
  icloud: ['Open https://account.apple.com and create an app-specific password under Sign-In and Security.'],
  yahoo: ['In your Yahoo account, create an app password under Security.'],
  fastmail: ['In Fastmail, create an app password for mail and calendars under Settings → Privacy & Security.'],
  other: ['Check your mail provider docs for IMAP/SMTP app password settings.'],
}

/** Interactive setup wizard. Nyx runtime itself is stopped while this runs. */
export async function runSetup(options: SetupOptions): Promise<void> {
  const { homeDir, env = process.env } = options
  const state = join(homeDir, 'state')
  const wasInUse = existsSync(join(state, 'agent.sqlite'))
  const kernel = new NyxKernel()
  const vault = new CredentialsVault({ homeDir, env })
  const settings = new SettingsStore(join(homeDir, 'settings.json'))
  kernel.provide('vault', vault)
  kernel.provide('settings', settings)
  const abilities = new AbilityRegistry(settings, kernel)
  kernel.provide('abilities', abilities)
  const agentName = vault.resolve('SOVEREIGN_AGENT_NAME')
  const ownerTitle = vault.resolve('SOVEREIGN_OWNER_TITLE')
  const auth = await kernel.mount(new NyxAuthService({
    dbPath: join(state, 'auth.sqlite'),
    ...(options.scryptCost === undefined ? {} : { scryptCost: options.scryptCost }),
  }))
  const llm = await kernel.mount(new NyxLlmService())
  const router = await kernel.mount(new NyxRouterService({ dbPath: join(state, 'router.sqlite') }))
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
  const say = (text: string): void => { questions.say(text) }
  const steps = (lines: readonly string[]): void => {
    say(renderCard('How to get it', lines.map((line, index) => `${index + 1}. ${line}`), 'border', questions.color))
  }
  const report = (result: CheckResult): void => {
    const icon = result.state === 'works' ? style('✓', 'mint', questions.color) : style('!', 'crimson', questions.color)
    say(`  ${icon} ${result.words}`)
  }
  const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

  const askKey = async (label: string, about = 'Enter to go back'): Promise<string> => {
    for (;;) {
      const key = await questions.askSecret(`${label} (${about})`)
      if (key === '' || (!/\s/.test(key) && key.length >= 8)) return key
      say(style('! That does not look like a valid key. Paste it again without spaces.', 'crimson', questions.color))
    }
  }

  async function setUpAddress(): Promise<void> {
    settings.set(DOMAIN_SETTING, await askDomain(questions, chosenDomain(settings), vault.resolve('NYX_SERVER_ADDRESS') ?? '', options.findAddresses))
  }

  async function setUpSecurity(): Promise<void> {
    if (auth.isSetUp) {
      say(style('  ✓ Owner password and authenticator (TOTP) are already configured.', 'mint', questions.color))
      return
    }
    let password = ''
    for (;;) {
      const first = await questions.askSecret('Owner password (min 10 chars, Enter to skip)')
      if (first === '') return
      const problem = describePasswordProblem(first)
      if (problem !== undefined) {
        say(style(`! ${problem}`, 'crimson', questions.color))
        continue
      }
      const second = await questions.askSecret('Confirm owner password')
      if (second !== first) {
        say(style('! Passwords do not match. Try again.', 'crimson', questions.color))
        continue
      }
      password = first
      break
    }

    const offer = auth.beginLocalSetup()
    say('')
    say(style('  Scan this QR code with your authenticator app (1Password, Google Authenticator, Authy, etc.):', 'fg', questions.color))
    say('')
    say(qrText(offer.uri))
    say(renderCard('Manual Authenticator Key', [
      `Secret : ${offer.secret}`,
      `Account: owner`,
    ], 'border', questions.color))

    for (;;) {
      const code = await questions.ask('6-digit authenticator code (Enter to cancel)')
      if (code === '') return
      try {
        const recoveryCodes = await questions.spin('Verifying code and sealing owner credentials…', () =>
          auth.completeLocalSetup({ draftId: offer.draftId, password, code }),
        )
        say(style('  ✓ Owner password and authenticator are active.', 'mint', questions.color))
        const pairs: string[] = []
        for (let i = 0; i < recoveryCodes.length; i += 2) {
          const left = (recoveryCodes[i] ?? '').padEnd(22)
          const right = recoveryCodes[i + 1] ?? ''
          pairs.push(`  ${left}${right}`)
        }
        say(renderCard('Recovery Codes — Save Now (Shown Once)', pairs, 'amber', questions.color))
        if (questions.isTerminal) await questions.ask('Press Enter once you have saved them')
        return
      } catch (error) {
        say(style(`! ${reasonOf(error)}`, 'crimson', questions.color))
      }
    }
  }

  async function setUpModel(): Promise<void> {
    for (;;) {
      const ready = PROVIDER_TIERS.filter(item => item.key !== undefined)
      const pair = await questions.select(
        ready,
        item => ({
          label: item.label.padEnd(14),
          badge: `~$${dayCost(item.fast).toFixed(2)}/d`,
          hint: item.about ?? '',
        }),
        'Choose an AI provider',
        { allowSkip: true, skipLabel: 'Skip AI model for now' },
      )
      if (pair?.key === undefined) return
      steps([`Open ${keyPage(pair.provider)} and sign in.`, ...(pair.pay === undefined ? [] : [pair.pay]), 'Create an API key and paste it below. It is encrypted in your local vault.'])
      for (;;) {
        const key = await askKey(`${pair.label} API key`)
        if (key === '') break
        const trial = await questions.spin(`Testing ${pair.label} API key…`, () => llm.tryRoute(pair.fast, { apiKey: key }))
        if (!trial.works && (trial.problem.kind === 'refused-key' || trial.problem.kind === 'not-allowed')) {
          say(style(`! ${pair.label} refuses this key. Copy it again.`, 'crimson', questions.color))
          continue
        }
        vault.setSecret(pair.key, key)
        const choice = CHOICE_IDS.find(id => id === readModelChoice(router)) ?? 'mixed'
        chooseModels(router, pair, choice)
        const { primaryRoute } = router.resolveRolePlan('coordinator')
        report(record.keep('model', trial.works ? { state: 'works', words: `${pair.label} answers, and your key works.` } : { state: 'broken', words: trial.problem.words }, primaryRoute))
        if (trial.works) say(style(`    She says: ${trial.text}`, 'muted', questions.color))
        await setLimit()
        return
      }
    }
  }

  async function setLimit(): Promise<void> {
    say(style('  Optional daily spend cap (0 = unlimited).', 'muted', questions.color))
    for (;;) {
      const answer = await questions.ask('Dollars per day (0 = unlimited)', String(settings.get('dailyLimitUsd') ?? vault.resolve('SOVEREIGN_DAILY_BUDGET_USD') ?? '0'))
      const usd = Number(answer.replace(/^\$/, '').replace(',', '.'))
      if (Number.isFinite(usd) && usd >= 0 && usd <= 10_000) { settings.set('dailyLimitUsd', usd); return }
      say(style('! Please type a number, for example 10.', 'crimson', questions.color))
    }
  }

  async function setUpSearch(): Promise<void> {
    for (;;) {
      const service = await questions.select(
        searchChoices(SEARCH_MAKERS),
        item => ({ label: item.label.padEnd(24), hint: item.about ?? '' }),
        'Add an optional search provider (Keenable already works keyless)',
        { allowSkip: true, skipLabel: 'Keep Keenable default' },
      )
      if (service === undefined) return
      const isAddress = service.page === undefined
      steps(isAddress ? ['Ensure JSON output format is enabled in SearXNG.', 'Enter the URL reachable from this server.'] : [`Open ${service.page} and create an API key.`, 'Paste the key below. It is stored encrypted.'])
      for (;;) {
        const value = isAddress ? await questions.ask('Address, like http://192.168.1.20:8888 (Enter to go back)') : await askKey(`${service.label} key`)
        if (value === '') break
        if (isAddress && !/^https?:\/\/[^\s/]+/.test(value)) { say(style('! An address starts with http:// or https://.', 'crimson', questions.color)); continue }
        const trial = await questions.spin(`Testing ${service.label}…`, () => trySearchKey(SEARCH_MAKERS, service.name, value))
        if (!trial.works) {
          say(style(`! ${trial.problems.join(' ') || 'It found nothing.'}`, 'crimson', questions.color))
          continue
        }
        vault.setSecret(service.name, value)
        report(record.keep('search', judgeSearch(trial, true), searchChoices(SEARCH_MAKERS).map(item => item.name).filter(name => vault.has(name)).join()))
        if (trial.found !== '') say(style(`    The first page that she found: ${trial.found}`, 'muted', questions.color))
        return
      }
    }
  }

  async function setUpAsking(): Promise<void> {
    const currentPreset = typeof settings.get('autonomyPreset') === 'string' && settings.get('autonomyPreset') !== ''
      ? String(settings.get('autonomyPreset'))
      : (settings.get(OUTSIDE_SETTING) === 'go' ? 'turbo' : 'ask-first')
    const currentIdx = Math.max(0, AUTONOMY_PRESETS.findIndex(item => item.id === currentPreset))
    const chosen = await questions.select(
      AUTONOMY_PRESETS,
      item => ({
        label: item.label.padEnd(18),
        hint: item.summary,
        ...(item.id === currentPreset ? { badge: 'current' } : {}),
        ...(item.warning === undefined ? {} : { warning: item.warning }),
      }),
      'Select Sentinel autonomy tier',
      { initialIndex: currentIdx, allowSkip: true, skipLabel: `Keep current (${AUTONOMY_PRESETS[currentIdx]?.label ?? 'Ask First'})` },
    )
    const selected = chosen ?? AUTONOMY_PRESETS.find(item => item.id === currentPreset) ?? AUTONOMY_PRESETS[0]!
    if (selected.warning) {
      say(style(`! Warning: ${selected.warning}`, 'crimson', questions.color))
    }
    if (chosen !== undefined && chosen.id !== currentPreset) {
      const existing = typeof settings.get('policy') === 'object' && settings.get('policy') !== null
        ? settings.get('policy') as Record<string, unknown>
        : {}
      const preserved = existing['own-requests'] === 'deny' ? { 'own-requests': 'deny' } : {}
      settings.set('policy', preserved)
    }
    settings.set('autonomyPreset', selected.id)
    settings.set(OUTSIDE_SETTING, selected.id === 'turbo' || selected.id === 'full-access' ? 'go' : 'ask')
    record.pass('asks')
    report({ state: 'works', words: `Autonomy set to ${selected.label}.` })
  }

  async function setUpAccounts(): Promise<void> {
    for (;;) {
      const provider = await questions.select(
        [...PROVIDERS.filter(item => item.signIn === undefined && item.isForHer !== true), { id: 'link', label: 'Calendar link' }],
        item => ({
          label: item.label.padEnd(16),
          hint: item.id === 'link' ? 'Read-only secret iCal URL (e.g. Google Calendar)' : item.id === 'gmail' ? 'IMAP/SMTP via App Password' : 'Mail & calendar account',
        }),
        ownersAccounts(accounts).length === 0 ? 'Connect mail or calendar (optional)' : 'Connect another mail or calendar?',
        { allowSkip: true, skipLabel: ownersAccounts(accounts).length === 0 ? 'Skip for now' : 'Done with mail & calendar' },
      )
      if (provider === undefined) return
      try {
        if (provider.id === 'link') {
          const link = await questions.askSecret('Calendar iCal URL (Enter to go back)')
          if (link === '') continue
          await questions.spin('Reading calendar feed…', () => accounts.add({ provider: 'link', link }))
        } else {
          steps(APP_PASSWORDS[provider.id] ?? [])
          const address = await questions.ask('Your mail address (Enter to go back)')
          if (address === '') continue
          const password = await questions.askSecret('App password (encrypted in vault)')
          const hosts = provider.id === 'other' ? {
            imapHost: await questions.ask('IMAP host', `imap.${address.split('@')[1] ?? ''}`),
            smtpHost: await questions.ask('SMTP host', `smtp.${address.split('@')[1] ?? ''}`),
            caldav: await questions.ask('CalDAV URL (Enter for none)'),
          } : {}
          await questions.spin('Signing in…', () => accounts.add({ provider: provider.id, address, password, ...hosts }))
        }
        report(record.keep('accounts', await tryAccounts(accounts), ownersAccounts(accounts).map(item => item.id).join()))
      } catch (error) {
        say(style(`! ${reasonOf(error)}`, 'crimson', questions.color))
      }
    }
  }

  async function setUpPlugins(): Promise<void> {
    for (;;) {
      const other = { id: '', name: 'Custom MCP / Plugin', about: 'URL or stdio command' }
      const line = await questions.select(
        [...PLUGIN_PICKS.filter(item => item.how === 'token'), other],
        item => ({ label: item.name.padEnd(20), hint: item.about }),
        forge.listMcpServers().length === 0 ? 'Connect a plugin or MCP server (optional)' : 'Add another plugin?',
        { allowSkip: true, skipLabel: forge.listMcpServers().length === 0 ? 'Skip for now' : 'Done with plugins' },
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
        say(style(`! ${wordsForTrouble(error, pick?.name ?? 'This plugin')}`, 'crimson', questions.color))
      }
    }
  }

  async function addPlugin(wanted: Record<string, unknown>): Promise<void> {
    const answer = await questions.spin('Connecting plugin…', () => desk.add(wanted))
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
      say(renderCard('External Command Confirmation', [
        'This runs a third-party program on your server:',
        `  ${answer.sure}`,
      ], 'amber', questions.color))
      if (!await questions.askYes('Do you trust this program?', false)) return
      const place = answer.needsHome === true ? { isBesideHer: await questions.askYes('Allow access to your home network (and local memory/keys)?', false) } : {}
      await addPlugin({ ...wanted, isSure: true, ...place })
    } else if (answer.plugin !== undefined) {
      const { name, tools } = answer.plugin
      report({ state: 'works', words: `${name} is connected, with ${tools.length === 1 ? '1 tool' : `${tools.length} tools`}.` })
    }
  }

  // Domain-first + in-terminal auth 7-step flow.
  const parts: readonly Part[] = [
    {
      id: 'domain',
      title: 'Domain & HTTPS',
      run: setUpAddress,
      about: ['Bind your domain now so Nyx serves over automatic HTTPS on desktop and mobile.'],
      now: () => chosenDomain(settings) ?? '',
    },
    {
      id: 'security',
      title: 'Owner security',
      run: setUpSecurity,
      about: ['Set your login password and scan the TOTP authenticator QR right here — no browser bootstrap needed.'],
      now: () => auth.isSetUp ? 'Password + TOTP active' : '',
    },
    {
      id: 'model',
      title: 'AI model',
      run: setUpModel,
      about: ['Connect an LLM provider API key (encrypted locally). Daily budget cap is optional.'],
      now: () => llm.isProviderConfigured(activePair(router, llm).provider) ? activePair(router, llm).label : '',
    },
    {
      id: 'search',
      title: 'Web search',
      run: setUpSearch,
      about: ['Keenable keyless search works out of the box. Optionally add another provider or SearXNG.'],
      now: () => searchChoices(SEARCH_MAKERS).filter(item => vault.has(item.name)).map(item => item.label).join(', '),
    },
    {
      id: 'autonomy',
      title: 'Autonomy & permissions',
      run: setUpAsking,
      about: ['Choose one of the 4 Sentinel approval tiers (Ask First, Approve For Me, Turbo, Full Access).'],
      now: () => AUTONOMY_PRESETS.find(item => item.id === settings.get('autonomyPreset'))?.label
        ?? OUTSIDE_CHOICES.find(item => item.id === settings.get(OUTSIDE_SETTING))?.label
        ?? '',
    },
    {
      id: 'accounts',
      title: 'Mail and calendar',
      run: setUpAccounts,
      about: ['Optional: connect Gmail, iCloud, Fastmail, or a read-only iCal feed.'],
      now: () => ownersAccounts(accounts).map(item => item.address || item.label).join(', '),
    },
    {
      id: 'plugins',
      title: 'Plugins',
      run: setUpPlugins,
      about: ['Optional: connect token-based plugins or custom MCP servers.'],
      now: () => forge.listMcpServers().map(item => item.config.label ?? item.name).join(', '),
    },
  ]

  const setUp = async (part: Part, at?: number): Promise<void> => {
    if (at !== undefined) {
      say(renderStepHeader(at, parts.length, part.title, questions.color))
    } else {
      questions.title(part.title)
    }
    for (const line of part.about) say(style(`  ${line}`, 'muted', questions.color))
    await part.run()
  }

  try {
    say(renderBanner('NYX SOVEREIGN OS', 'Interactive Setup · Domain, Security & Runtime', questions.color))
    if (record.read().passed === undefined && parts.every(part => part.now() === '')) {
      const name = await questions.ask('What should Nyx call you? (Enter to skip)')
      if (name !== '' && name.length <= LONGEST_NAME && !/^sk-\S{8,}|\p{Cc}/u.test(name)) {
        memory.updatePersona({ ownerTitle: name })
        record.pass('you')
      } else if (name !== '') {
        say(style('! That does not look like a name. You can set it later in Settings.', 'amber', questions.color))
      }
      for (const [index, part] of parts.entries()) await setUp(part, index + 1)
    }
    for (;;) {
      say(renderSummaryBox(parts.map(item => ({
        label: item.title,
        value: item.now() || 'not set up',
        configured: item.now() !== '',
      })), questions.color))
      const part = await questions.select(
        parts,
        item => ({
          label: item.title.padEnd(24),
          hint: item.now() || 'not set up',
          ...(item.now() !== '' ? { badge: 'ready' } : {}),
        }),
        'Change a section or finish setup',
        { allowSkip: true, skipLabel: 'Finish & continue' },
      )
      if (part === undefined) break
      await setUp(part)
    }
    record.save({})
  } finally {
    questions.close()
    await kernel.shutdown()
  }
}
