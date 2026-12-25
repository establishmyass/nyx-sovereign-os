/**
 * `nyx setup`: the parts that she can use, offered one after the other in the terminal. Each says what it is for and
 * where to get it, can be left out, and is tried with a real call. What works is saved at once, and the app shows it.
 * @module @nyx-os/cli/setup
 */

import { lookup } from 'node:dns/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { Writable } from 'node:stream'
import { MAIL_WAYS, SEARCH_MAKERS } from '@nyx-os/adapters'
import { SkillStore, isTimeZone, ownerTime, readClock, zoneOfClock } from '@nyx-os/agent'
import { qrText } from '@nyx-os/auth'
import { TelegramPairing, TelegramProblem, type TelegramOwner } from '@nyx-os/channels'
import { AccountBook, NyxForgeService, PROVIDERS } from '@nyx-os/forge'
import { LocalWorkspace, openWorkspace } from '@nyx-os/workspace'
import { AbilityRegistry, CredentialsVault, DOMAIN_SETTING, NyxKernel, SettingsStore, Slot, chosenDomain, lookUpThrough, parseDomain, readWayOut } from '@nyx-os/kernel'
import { NyxLlmService } from '@nyx-os/llm'
import { NyxMemoryService } from '@nyx-os/memory'
import { NyxMeshService } from '@nyx-os/mesh'
import { NyxRouterService } from '@nyx-os/router'
import { MAIL_SLOT, searchChoices, trySearchKey, type MailWay } from '@nyx-os/slots'
import { CHOICE_IDS, OUTSIDE_CHOICES, OUTSIDE_SETTING, PLUGIN_PICKS, PROVIDER_TIERS, PluginDesk, SKILL_PICKS, SetupRecord, activePair, chooseModels, dayCost, helloOnTelegram, judgeSearch, keyPage, ownersAccounts, readModelChoice, telegramMark, telegramWorks, tryAccounts, wordsForTrouble, type CheckResult } from '@nyx-os/web'

const LONGEST_NAME = 40

/** The owner left before the end. */
export class SetupStopped extends Error {
  constructor() {
    super('Stopped. What worked before is saved. Go on at any time with: nyx setup')
  }
}

/** Asks one question after the other, also when the answers come from a file. */
class Questions {
  private readonly lines: string[] = []
  private readonly reader: Interface
  private readonly output: NodeJS.WritableStream
  readonly isTerminal: boolean
  private waiting: { answer: (line: string) => void, stop: (reason: Error) => void } | undefined
  private isClosed = false
  private isHidden = false

  constructor(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
    this.output = output
    this.isTerminal = (input as NodeJS.ReadStream).isTTY === true
    // Everything that the terminal repeats goes through here, so a secret can be kept off the screen.
    const screen = new Writable({
      write: (chunk, _encoding, done) => {
        if (!this.isHidden) output.write(chunk as Buffer)
        done()
      },
    })
    this.reader = createInterface({ input, output: screen, terminal: this.isTerminal, historySize: 0 })
    this.reader.on('line', (line) => {
      const { waiting } = this
      this.waiting = undefined
      if (waiting === undefined) this.lines.push(line)
      else waiting.answer(line)
    })
    this.reader.on('close', () => {
      this.isClosed = true
      this.waiting?.stop(new SetupStopped())
    })
  }

  /** Set the first line of a part apart, where the screen can. */
  title(text: string): void {
    this.say(this.isTerminal && process.env.NO_COLOR === undefined ? `\n\u001B[1m${text}\u001B[0m` : `\n${text}`)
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
    return new Promise((answer, stop) => {
      this.waiting = { answer, stop }
      this.reader.setPrompt(prompt)
      this.reader.prompt()
    })
  }

  async ask(question: string, usual = ''): Promise<string> {
    const answer = (await this.next(usual === '' ? `${question}: ` : `${question} [${usual}]: `)).trim()
    if (!this.isTerminal) this.output.write('\n')
    return answer === '' ? usual : answer
  }

  /** Like `ask`, but what the owner types or pastes never appears. */
  async askSecret(question: string): Promise<string> {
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
    for (;;) {
      const answer = (await this.ask(`${question} [${usual ? 'Y/n' : 'y/N'}]`)).toLowerCase()
      if (answer === '') return usual
      if (answer === 'y' || answer === 'yes') return true
      if (answer === 'n' || answer === 'no') return false
      this.say('Please type y or n.')
    }
  }

  /** Something that takes long. Ctrl+C ends the wait for it. */
  unlessLeft<T>(work: () => Promise<T>): Promise<T> {
    if (this.isClosed && this.lines.length === 0) return Promise.reject(new SetupStopped())
    return new Promise((done, stop) => {
      this.waiting = { answer: line => this.lines.push(line), stop }
      work().then(done, stop).finally(() => { this.waiting = undefined })
    })
  }

  /** Any of a few lines. */
  async chooseSome<T>(options: readonly T[], show: (option: T) => string, question: string): Promise<readonly T[]> {
    this.say(`\n${options.map((option, index) => `  ${index + 1}. ${show(option)}`).join('\n')}\n`)
    for (;;) {
      const answer = (await this.ask(question)).toLowerCase()
      if (answer === '') return []
      if (answer === 'all') return options
      const chosen = answer.split(/[\s,]+/).filter(Boolean).map(word => /^\d+$/.test(word) ? options[Number(word) - 1] : undefined)
      if (chosen.every(option => option !== undefined)) return [...new Set(chosen)]
      this.say(`Please type numbers from 1 to ${options.length} with spaces between them, "all", or press Enter.`)
    }
  }

  /** One of a few lines, or nothing when the owner leaves it out. */
  async choose<T>(options: readonly T[], show: (option: T) => string, question: string): Promise<T | undefined> {
    this.say(`\n${options.map((option, index) => `  ${index + 1}. ${show(option)}`).join('\n')}\n`)
    for (;;) {
      const answer = await this.ask(question)
      if (answer === '') return undefined
      const chosen = /^\d+$/.test(answer) ? options[Number(answer) - 1] : undefined
      if (chosen !== undefined) return chosen
      this.say(`Please type a number from 1 to ${options.length}, or press Enter.`)
    }
  }

  close(): void {
    this.reader.close()
  }
}

/** Where a name leads, or nothing while nobody knows it. */
const readAddresses = async (domain: string): Promise<string[]> => {
  const wayOut = readWayOut()
  return (wayOut === undefined ? lookup(domain, { all: true }).then(found => found.map(item => item.address)) : lookUpThrough(wayOut, domain, { isHerOwn: true })).catch(() => [])
}

async function askDomain(questions: Questions, current: string | undefined, serverAddress: string, findAddresses: (domain: string) => Promise<string[]> = readAddresses): Promise<string> {
  questions.say([
    '',
    '  1. If you have no domain yet, any domain shop sells one for about $10 a year.',
    '  2. Where you got it, open its DNS settings and add an A record.',
    `     Name: nyx     Value: ${serverAddress || 'the IP address of this server, which your provider shows you'}`,
    '  3. Type the whole name here.',
    '',
  ].join('\n'))
  for (;;) {
    const answer = await questions.ask(current === undefined ? 'Your domain (Enter to skip)' : 'Your domain ("none" removes it)', current)
    if (answer === '' || answer.toLowerCase() === 'none') return ''
    const domain = parseDomain(answer)
    if (domain === undefined) {
      questions.say('Please type only the name, for example nyx.example.com.')
      continue
    }
    if (domain === current) return domain
    for (;;) {
      const found = await findAddresses(domain)
      if (found.length > 0 && (serverAddress === '' || found.includes(serverAddress))) {
        questions.say(serverAddress === '' ? `${domain} leads to ${found[0]}. That should be this server.` : `${domain} leads to this server.`)
        return domain
      }
      questions.say(found.length === 0
        ? `Nobody knows ${domain} yet. A new record can take some minutes.`
        : `${domain} leads to ${found[0]}, but this server has ${serverAddress}. Check the value of the A record.`)
      if (!await questions.askYes('Look again?')) {
        questions.say('She keeps the name, and can be reached there as soon as it leads here.')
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
}

interface Part {
  readonly title: string
  /** What it is good for, before the owner decides. */
  readonly about: readonly string[]
  /** What it is now, or nothing while it isn't set up. */
  readonly now: () => string
  readonly run: () => Promise<void>
}

/** The way to a password that only this one program gets. */
const APP_PASSWORDS: Readonly<Record<string, readonly string[]>> = {
  gmail: ['Turn on 2-Step Verification for your Google account.', 'Open https://myaccount.google.com/apppasswords and make an app password. Your normal one doesn\'t work here.'],
  icloud: ['Open https://account.apple.com, and make an app-specific password under Sign-In and Security.'],
  yahoo: ['In your Yahoo account, make an app password under Security.'],
  fastmail: ['In Fastmail, make an app password for mail and calendars, under Settings, Privacy and Security.'],
  other: ['Your provider\'s help pages say whether you need a password for apps.'],
}

/** Let the owner pick what she can use, one part after the other. Nyx herself doesn't run meanwhile. */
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
  const llm = await kernel.mount(new NyxLlmService())
  const router = await kernel.mount(new NyxRouterService({ dbPath: join(state, 'router.sqlite') }))
  const memory = await kernel.mount(new NyxMemoryService({
    path: join(state, 'memory.sqlite'),
    initialPersona: {
      ...(agentName === undefined ? {} : { agentName }),
      ...(ownerTitle === undefined ? {} : { ownerTitle }),
    },
  }))
  const accounts = new AccountBook({ ways: new Slot<MailWay>({ id: MAIL_SLOT, secret: name => vault.resolve(name) }, MAIL_WAYS), settings, vault, workspace: new LocalWorkspace({ root: homeDir }), timeZone: () => { const known = settings.get('timeZone'); return isTimeZone(known) ? known : 'UTC' } })
  const forge = await kernel.mount(new NyxForgeService({
    dbPath: join(state, 'forge.sqlite'), registerTools: false,
    // Where she has a container for programs, those of plugins start there from the first moment on.
    ...(env.NYX_WORKSPACE_DOOR?.trim() ? { workspace: openWorkspace({ root: env.NYX_WORKSPACE ?? homeDir, door: env.NYX_WORKSPACE_DOOR.trim() }, { watches: false }) } : {}),
  }))
  await kernel.mount(new NyxMeshService({ dbPath: join(state, 'mesh.sqlite'), registerTools: false }))
  const desk = new PluginDesk(() => forge, () => vault)
  const skills = new SkillStore({ skillsDir: join(homeDir, 'skills'), ...(wasInUse ? { dbPath: join(state, 'agent.sqlite') } : {}) })
  const record = new SetupRecord(() => settings, () => wasInUse)
  const questions = new Questions(options.input ?? process.stdin, options.output ?? process.stdout)
  const say = (text: string): void => { questions.say(text) }
  const steps = (lines: readonly string[]): void => { say(`\n${lines.map((line, index) => `  ${index + 1}. ${line}`).join('\n')}\n`) }
  const report = (result: CheckResult): void => { say(`${result.state === 'works' ? '✓' : '!'} ${result.words}`) }
  const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

  /** A key that stays invisible. An empty one goes back. */
  const askKey = async (label: string, about = 'Enter to go back'): Promise<string> => {
    for (;;) {
      const key = await questions.askSecret(`${label} (${about})`)
      if (key === '' || (!/\s/.test(key) && key.length >= 8)) return key
      say('That doesn\'t look right. Copy it again, without spaces.')
    }
  }

  async function setUpModel(): Promise<void> {
    for (;;) {
      const ready = PROVIDER_TIERS.filter(item => item.key !== undefined)
      const pair = await questions.choose(ready, item => `${item.label.padEnd(15)}${`about $${dayCost(item.fast).toFixed(2)}`.padEnd(13)}${item.about}`, 'Number (Enter to skip)')
      if (pair?.key === undefined) return
      steps([`Open ${keyPage(pair.provider)} and sign in, or make an account.`, ...(pair.pay === undefined ? [] : [pair.pay]), 'Make a new key there, copy it, and paste it here. It stays invisible, and is kept encrypted.'])
      for (;;) {
        const key = await askKey(`${pair.label} key`)
        if (key === '') break
        say(`Got ${key.length} characters. Asking ${pair.label} for a first sentence…`)
        const trial = await llm.tryRoute(pair.fast, { apiKey: key })
        if (!trial.works && (trial.problem.kind === 'refused-key' || trial.problem.kind === 'not-allowed')) {
          say(`! ${pair.label} refuses this key. Copy it again.`)
          continue
        }
        vault.setSecret(pair.key, key)
        const choice = CHOICE_IDS.find(id => id === readModelChoice(router)) ?? 'mixed'
        chooseModels(router, pair, choice)
        const { primaryRoute } = router.resolveRolePlan('coordinator')
        report(record.keep('model', trial.works ? { state: 'works', words: `${pair.label} answers, and your key works.` } : { state: 'broken', words: trial.problem.words }, primaryRoute))
        if (trial.works) say(`  She says: ${trial.text}`)
        await setLimit()
        return
      }
    }
  }
  async function setLimit(): Promise<void> {
    say('\nShe stops for the day when this much is spent, so that a mistake never gets expensive. 0 means no limit.')
    for (;;) {
      const answer = await questions.ask('Dollars per day', String(settings.get('dailyLimitUsd') ?? vault.resolve('SOVEREIGN_DAILY_BUDGET_USD') ?? '10'))
      const usd = Number(answer.replace(/^\$/, '').replace(',', '.'))
      if (Number.isFinite(usd) && usd >= 0 && usd <= 10_000) { settings.set('dailyLimitUsd', usd); return }
      say('Please type a number, for example 10.')
    }
  }

  async function setUpSearch(): Promise<void> {
    for (;;) {
      const service = await questions.choose(searchChoices(SEARCH_MAKERS), item => `${item.label.padEnd(25)}${item.about ?? ''}`, 'Number (Enter to skip)')
      if (service === undefined) return
      const isAddress = service.page === undefined
      steps(isAddress ? ['Its settings must allow the format "json".', 'Write its address here, the way that this server reaches it.'] : [`Open ${service.page} and make an account.`, 'Copy the key from there, and paste it here. It stays invisible, and is kept encrypted.'])
      for (;;) {
        const value = isAddress ? await questions.ask('Address, like http://192.168.1.20:8888 (Enter to go back)') : await askKey(`${service.label} key`)
        if (value === '') break
        if (isAddress && !/^https?:\/\/[^\s/]+/.test(value)) { say('An address starts with http:// or https://.'); continue }
        say('Searching for the weather…')
        const trial = await trySearchKey(SEARCH_MAKERS, service.name, value)
        if (!trial.works) {
          say(`! ${trial.problems.join(' ') || 'It found nothing.'}`)
          continue
        }
        vault.setSecret(service.name, value)
        report(record.keep('search', judgeSearch(trial, true), searchChoices(SEARCH_MAKERS).map(item => item.name).filter(name => vault.has(name)).join()))
        if (trial.found !== '') say(`  The first page that she found: ${trial.found}`)
        return
      }
    }
  }

  async function setUpTelegram(): Promise<void> {
    steps(['In Telegram, open @BotFather and send /newbot. Any name works.', 'Copy the token that it gives you, and paste it here. It stays invisible, and is kept encrypted.'])
    const way = { apiBaseUrl: vault.resolve('TELEGRAM_API_URL') }
    for (;;) {
      const token = await questions.askSecret('Token (Enter to skip)')
      if (token === '') return
      try {
        const pairing = await TelegramPairing.start({ token, ...way })
        say(`\nThis is @${pairing.bot}. Now open it, and press Start. So she knows which account is yours, and answers nobody else.\n\n  ${pairing.link}\n`)
        if (questions.isTerminal) say(`Or scan this with the camera of your phone:\n${qrText(pairing.link)}`)
        say('Waiting for you to press Start…')
        let owner: TelegramOwner | undefined
        for (let rounds = 1; owner === undefined; rounds += 1) {
          owner = await questions.unlessLeft(() => pairing.wait(20))
          if (owner === undefined && rounds % 6 === 0 && !await questions.askYes('Nothing came yet. Wait longer?')) return
        }
        vault.setSecret('TELEGRAM_BOT_TOKEN', token)
        vault.setSecret('TELEGRAM_ALLOWED_USER_IDS', owner.id)
        record.keep('telegram', telegramWorks(pairing.bot), telegramMark(vault))
        await pairing.greet(owner, helloOnTelegram(memory.getPersona().agentName))
        report({ state: 'works', words: `It works${owner.name === '' ? '' : `, ${owner.name}`}. She wrote to you there, and answers as soon as she runs.` })
        await setClock()
        return
      } catch (error) {
        if (!(error instanceof TelegramProblem)) throw error
        say(`! ${error.message}`)
      }
    }
  }

  /** Somebody may write to her in Telegram long before the app tells her about their clock. */
  async function setClock(): Promise<void> {
    if (isTimeZone(settings.get('timeZone'))) return
    say('\nShe can\'t see your clock from there. With it, "tomorrow at nine" means your nine.')
    for (;;) {
      const answer = await questions.ask('What time is it for you now, such as 21:40 or 9:40 PM? (Enter to skip)')
      if (answer === '') return
      const minutes = readClock(answer)
      if (typeof minutes === 'number') {
        const timeZone = zoneOfClock(minutes, Date.now())
        settings.set('timeZone', timeZone)
        say(`✓ So it is ${ownerTime(Date.now(), timeZone)} for you. Her app corrects this by itself when you open it.`)
        return
      }
      say(minutes === 'half' ? 'Please add AM or PM, such as 9:40 PM.' : 'Please type hours and minutes, such as 21:40 or 9:40 PM.')
    }
  }

  async function setUpAccounts(): Promise<void> {
    for (;;) {
      const provider = await questions.choose(
        [...PROVIDERS.filter(item => item.signIn === undefined && item.isForHer !== true), { id: 'link', label: 'Calendar link' }],
        item => item.id === 'link' ? 'Calendar link, such as Google\'s "Secret address in iCal format". She can read it, but not add to it.' : item.id === 'gmail' ? 'Gmail. Its calendar comes as a link, the last one here.' : item.label,
        ownersAccounts(accounts).length === 0 ? 'Number (Enter to skip)' : 'Another one? Number (Enter to go on)',
      )
      if (provider === undefined) return
      try {
        if (provider.id === 'link') {
          const link = await questions.askSecret('Link (Enter to go back)')
          if (link === '') continue
          say('Reading it…')
          await accounts.add({ provider: 'link', link })
        } else {
          steps(APP_PASSWORDS[provider.id] ?? [])
          const address = await questions.ask('Your mail address (Enter to go back)')
          if (address === '') continue
          const password = await questions.askSecret('Password for apps (stays invisible, and is kept encrypted)')
          const hosts = provider.id === 'other' ? {
            imapHost: await questions.ask('Server for mail in (IMAP)', `imap.${address.split('@')[1] ?? ''}`),
            smtpHost: await questions.ask('Server for mail out (SMTP)', `smtp.${address.split('@')[1] ?? ''}`),
            caldav: await questions.ask('Address of the calendar (CalDAV, Enter for none)'),
          } : {}
          say('Signing in…')
          await accounts.add({ provider: provider.id, address, password, ...hosts })
        }
        report(record.keep('accounts', await tryAccounts(accounts), ownersAccounts(accounts).map(item => item.id).join()))
      } catch (error) {
        say(`! ${reasonOf(error)}`)
      }
    }
  }

  async function setUpSkills(): Promise<void> {
    const taken = new Set(skills.listSkills().map(item => item.name))
    const chosen = await questions.chooseSome(SKILL_PICKS, item => `${item.name.padEnd(28)}${taken.has(item.name) ? 'She knows it already.' : item.about}`, 'Numbers with spaces, or "all" (Enter to skip)')
    const added = chosen.filter(item => !taken.has(item.name))
    for (const item of added) skills.save(undefined, { name: item.name, description: `${item.about}. ${item.when}`, stepsMarkdown: item.steps })
    if (added.length > 0) report({ state: 'works', words: `She knows ${added.length === 1 ? 'it' : `these ${added.length}`} now. You read and change ${added.length === 1 ? 'it' : 'them'} in the app, under Connections, Skills.` })
  }

  async function setUpPlugins(): Promise<void> {
    for (;;) {
      const other = { id: '', name: 'Any other', about: 'From the address or the command in its guide' }
      const line = await questions.choose([...PLUGIN_PICKS.filter(item => item.how === 'token'), other], item => `${item.name.padEnd(15)}${item.about}`, forge.listMcpServers().length === 0 ? 'Number (Enter to skip)' : 'Another one? Number (Enter to go on)')
      if (line === undefined) return
      const pick = PLUGIN_PICKS.find(item => item.id === line.id)
      let wanted: Record<string, unknown>
      if (pick === undefined) {
        const pasted = await questions.ask('Address or command, in one line (Enter to go back)')
        if (pasted === '') continue
        wanted = { pasted, token: await questions.askSecret('Token, if it needs one (Enter for none)') }
      } else {
        steps([`Open ${pick.page} and sign in.`, ...pick.steps ?? []])
        const token = await askKey(`${pick.name} token`)
        if (token === '') continue
        wanted = { pick: pick.id, token }
      }
      try {
        await addPlugin(wanted)
      } catch (error) {
        say(`! ${wordsForTrouble(error, pick?.name ?? 'This plugin')}`)
      }
    }
  }
  async function addPlugin(wanted: Record<string, unknown>): Promise<void> {
    say('Trying it…')
    const answer = await desk.add(wanted)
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
      say(`\nThis runs a program from somebody else on her server:\n\n  ${answer.sure}\n`)
      if (!await questions.askYes('Do you trust who made it?', false)) return
      const place = answer.needsHome === true ? { isBesideHer: await questions.askYes('It needs your home network. Let it reach that? Then it can also reach her memory and keys.', false) } : {}
      await addPlugin({ ...wanted, isSure: true, ...place })
    } else if (answer.plugin !== undefined) {
      const { name, tools } = answer.plugin
      report({ state: 'works', words: `${name} is connected, with ${tools.length === 1 ? '1 tool' : `${tools.length} tools`}.` })
    }
  }

  /** What starts off, because most people never need it. */
  async function setUpAbilities(): Promise<void> {
    const extra = abilities.list().filter(item => item.startsOff === true)
    const chosen = await questions.chooseSome(extra, item => `${item.name.padEnd(30)}${abilities.isOn(item.id) ? '(on) ' : ''}${item.about}`, 'Numbers with spaces to switch them on or off (Enter to skip)')
    for (const { id, name } of chosen) {
      abilities.turn(id, !abilities.isOn(id))
      report({ state: 'works', words: `${name}: ${abilities.isOn(id) ? 'on' : 'off'}.` })
    }
  }

  async function setUpAsking(): Promise<void> {
    const now = settings.get(OUTSIDE_SETTING) === 'go' ? 'go' : 'ask'
    const chosen = await questions.choose(OUTSIDE_CHOICES, item => `${item.label.padEnd(15)}${item.about}${item.id === now ? ' (now)' : ''}`, 'Number (Enter leaves it as it is)')
    settings.set(OUTSIDE_SETTING, chosen?.id ?? now)
    record.pass('asks')
    report({ state: 'works', words: OUTSIDE_CHOICES.find(item => item.id === (chosen?.id ?? now))?.words ?? '' })
  }

  async function setUpAddress(): Promise<void> {
    settings.set(DOMAIN_SETTING, await askDomain(questions, chosenDomain(settings), vault.resolve('NYX_SERVER_ADDRESS') ?? '', options.findAddresses))
  }

  const parts: readonly Part[] = [
    {
      title: 'AI model', run: setUpModel,
      about: ['It does the thinking, so she can\'t answer without one. You use a key from your own account, and pay the provider', 'only for what she uses. The amount is what a busy day costs. What you write goes to the provider that you choose.'],
      now: () => llm.isProviderConfigured(activePair(router, llm).provider) ? activePair(router, llm).label : '',
    },
    {
      title: 'Web search', run: setUpSearch,
      about: ['For news, prices, opening hours and everything else that changes. You need only one of these.', 'Without one she asks DuckDuckGo, which often turns away servers.'],
      now: () => searchChoices(SEARCH_MAKERS).filter(item => vault.has(item.name)).map(item => item.label).join(', '),
    },
    {
      title: 'Telegram', run: setUpTelegram,
      about: ['You write to her there like to anyone else, also without her app. She answers only you, and asks you there', 'when something needs your yes. You find Discord and others in the app, under Connections.'],
      now: () => vault.has('TELEGRAM_BOT_TOKEN') && vault.has('TELEGRAM_ALLOWED_USER_IDS') ? 'your own bot' : '',
    },
    {
      title: 'Mail and calendar', run: setUpAccounts,
      about: ['Then she can tell you what needs you today, find things, and prepare answers. For Outlook, Microsoft wants', 'a few steps in a browser, so connect it in the app.'],
      now: () => ownersAccounts(accounts).map(item => item.address || item.label).join(', '),
    },
    {
      title: 'Skills', run: setUpSkills,
      about: ['A skill says how a kind of job is done, step by step. She follows it when it fits. These are ready to take,', 'and in the app you change them, write your own or show her how you do something.'],
      now: () => skills.listSkills().map(item => item.name).join(', '),
    },
    {
      title: 'Plugins', run: setUpPlugins,
      about: ['With a plugin she works in a service that you use. For Notion, Todoist and Linear you sign in with your browser,', 'so you add them in her app, under Connections, Plugins. The others work from here.'],
      now: () => forge.listMcpServers().map(item => item.config.label ?? item.name).join(', '),
    },
    {
      title: 'More that she can do', run: setUpAbilities,
      about: ['Most people need none of these. In the app, under Settings, What she can do, there is a switch for everything', 'that she can do, also for what is on from the start.'],
      now: () => abilities.list().filter(item => item.startsOff === true && abilities.isOn(item.id)).map(item => item.name).join(', '),
    },
    {
      title: 'Before she writes to others', run: setUpAsking,
      about: ['This counts for mail, messages, posts and links.'],
      now: () => OUTSIDE_CHOICES.find(item => item.id === settings.get(OUTSIDE_SETTING))?.label ?? '',
    },
    {
      title: 'Her address', run: setUpAddress,
      about: ['Your phone reaches her app at a domain of your own, for example nyx.example.com.', 'Without one you open the app from your computer, and Telegram still works on the phone.'],
      now: () => chosenDomain(settings) ?? '',
    },
  ]
  const setUp = async (part: Part, at?: number): Promise<void> => {
    questions.title(at === undefined ? part.title : `${at} of ${parts.length}  ${part.title}`)
    say(part.about.join('\n'))
    await part.run()
  }

  try {
    if (record.read().passed === undefined && parts.every(part => part.now() === '')) {
      questions.title('What should she be able to do?')
      say('Pick what you want now, and leave out the rest with Enter. Each part is tried for real, and what works is saved')
      say('at once. All of it is also in her app, under Settings, What works.')
      say('')
      const name = await questions.ask('What should she call you? (Enter to skip)')
      if (name !== '' && name.length <= LONGEST_NAME && !/^sk-\S{8,}|\p{Cc}/u.test(name)) { memory.updatePersona({ ownerTitle: name }); record.pass('you') }
      else if (name !== '') say('That doesn\'t look like a name. The app asks again.')
      for (const [index, part] of parts.entries()) await setUp(part, index + 1)
    }
    for (;;) {
      questions.title('What she can use')
      const part = await questions.choose(parts, item => `${item.title.padEnd(29)}${item.now() || 'not set up'}`, 'Number to set up or change one, or Enter when you are done')
      if (part === undefined) break
      await setUp(part)
    }
    record.save({})
  } finally {
    questions.close()
    skills.close()
    await kernel.shutdown()
  }
}
