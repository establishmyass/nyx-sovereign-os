/**
 * `nyx setup`: a few questions in the terminal, for the settings that she needs first. Everything here can be changed
 * in the app later. Nothing is saved before the last question, so Ctrl+C leaves all as it was.
 * @module @nyx-os/cli/setup
 */

import { lookup } from 'node:dns/promises'
import { join } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { Writable } from 'node:stream'
import { CredentialsVault, DOMAIN_SETTING, NyxKernel, SettingsStore, chosenDomain, parseDomain } from '@nyx-os/kernel'
import { NyxLlmService } from '@nyx-os/llm'
import { NyxMemoryService, type PersonaArchetype } from '@nyx-os/memory'

/** The same four as in the settings of the app. */
const CHARACTERS: readonly (readonly [PersonaArchetype, string])[] = [
  ['warm-companion', 'Warm companion: close, caring and easy to talk with'],
  ['chief-of-staff', 'Chief of staff: organized, direct and one step ahead'],
  ['hacker-girlfriend', 'Clever partner: playful, technical and on your side'],
  ['shadow-operator', 'Quiet operator: few words, gets things done'],
]

const LONGEST_NAME = 40

/** The owner left before the end. */
export class SetupStopped extends Error {
  constructor() {
    super('Stopped. Nothing was changed.')
  }
}

/** Asks one question after the other, also when the answers come from a file. */
class Questions {
  private readonly lines: string[] = []
  private readonly reader: Interface
  private readonly output: NodeJS.WritableStream
  private readonly isTerminal: boolean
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

  async askYes(question: string): Promise<boolean> {
    for (;;) {
      const answer = (await this.ask(`${question} [Y/n]`)).toLowerCase()
      if (answer === '' || answer === 'y' || answer === 'yes') return true
      if (answer === 'n' || answer === 'no') return false
      this.say('Please type y or n.')
    }
  }

  close(): void {
    this.reader.close()
  }
}

async function askKey(questions: Questions, vault: CredentialsVault, llm: NyxLlmService): Promise<string | undefined> {
  const isSaved = vault.has('DEEPSEEK_API_KEY')
  questions.say([
    '',
    'AI model',
    'It does the thinking. This is for a key from DeepSeek, the cheapest one: platform.deepseek.com/api_keys',
    'Put a few dollars on the account there first. For another provider press Enter, and add its key in the app.',
    'Paste the key and press Enter. It stays invisible, and is kept encrypted on this server.',
  ].join('\n'))
  for (;;) {
    const key = await questions.askSecret(isSaved ? 'DeepSeek key (Enter keeps the saved one)' : 'DeepSeek key (Enter to add it later)')
    if (key === '') {
      questions.say(isSaved ? 'The saved key stays.' : 'No key for now. She can\'t answer until you add one in the app, under Settings, What works.')
      return undefined
    }
    if (/\s/.test(key) || key.length < 8) {
      questions.say('That doesn\'t look like a key. Copy it again, without spaces.')
      continue
    }
    questions.say(`Got ${key.length} characters. Asking DeepSeek…`)
    const trial = await llm.tryRoute('deepseek/deepseek-flash', { apiKey: key })
    if (trial.works) {
      questions.say(`DeepSeek answers, and the key works. It says: ${trial.text}`)
      return key
    }
    if (trial.problem.kind !== 'refused-key') {
      questions.say(`${trial.problem.words} The key is kept, and you can try it again in the app.`)
      return key
    }
    questions.say('DeepSeek refuses this key. Try again, or press Enter to go on without it.')
  }
}

async function askLimit(questions: Questions, current: number): Promise<number> {
  questions.say('\nDaily limit\nShe stops using the paid model for the day when this is spent. 0 means no limit.')
  for (;;) {
    const answer = await questions.ask('Dollars per day', String(current))
    const usd = Number(answer.replace(/^\$/, '').replace(',', '.'))
    if (Number.isFinite(usd) && usd >= 0 && usd <= 10_000) return usd
    questions.say('Please type a number, for example 10.')
  }
}

/** Where a name leads, or nothing while nobody knows it. */
const readAddresses = (domain: string): Promise<string[]> => lookup(domain, { all: true }).then(found => found.map(item => item.address), () => [])

async function askDomain(questions: Questions, current: string | undefined, serverAddress: string, findAddresses: (domain: string) => Promise<string[]> = readAddresses): Promise<string> {
  questions.say([
    '',
    'Her address',
    'Your phone reaches her at a domain of your own, for example nyx.example.com.',
    'You can also do this later, in the app. Until then you reach her from your computer.',
    '',
    '  1. If you have no domain yet, any domain shop sells one for about $10 a year.',
    '  2. Where you got it, open its DNS settings and add an A record.',
    `     Name: nyx     Value: ${serverAddress || 'the IP address of this server, which your provider shows you'}`,
    '  3. Type the whole name here.',
    '',
  ].join('\n'))
  for (;;) {
    const answer = await questions.ask(current === undefined ? 'Your domain (Enter to do it later)' : 'Your domain ("none" removes it)', current)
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
  /** Only the question that belongs to the server. The app asks the others, one step at a time. */
  readonly onlyAddress?: boolean
  /** Where a domain leads, by the internet's own books unless a test says otherwise. */
  readonly findAddresses?: (domain: string) => Promise<string[]>
}

/**
 * Ask, show the answers, and save them after a yes. A running Nyx reads them when she starts again.
 * @returns the domain that the owner chose, or an empty text.
 */
export async function runSetup(options: SetupOptions): Promise<{ readonly domain: string }> {
  const { homeDir, env = process.env } = options
  const kernel = new NyxKernel()
  const vault = new CredentialsVault({ homeDir, env })
  const settings = new SettingsStore(join(homeDir, 'settings.json'))
  const agentName = vault.resolve('SOVEREIGN_AGENT_NAME')
  const ownerTitle = vault.resolve('SOVEREIGN_OWNER_TITLE')
  kernel.provide('vault', vault)
  const serverAddress = vault.resolve('NYX_SERVER_ADDRESS') ?? ''
  if (options.onlyAddress === true) {
    const questions = new Questions(options.input ?? process.stdin, options.output ?? process.stdout)
    try {
      const domain = await askDomain(questions, chosenDomain(settings), serverAddress, options.findAddresses)
      settings.set(DOMAIN_SETTING, domain)
      return { domain }
    } finally {
      questions.close()
      await kernel.shutdown()
    }
  }
  const llm = await kernel.mount(new NyxLlmService())
  const memory = await kernel.mount(new NyxMemoryService({
    path: join(homeDir, 'state', 'memory.sqlite'),
    initialPersona: {
      ...(agentName === undefined ? {} : { agentName }),
      ...(ownerTitle === undefined ? {} : { ownerTitle }),
      archetype: (vault.resolve('SOVEREIGN_PERSONA_ARCHETYPE') ?? 'hacker-girlfriend') as PersonaArchetype,
    },
  }))
  const questions = new Questions(options.input ?? process.stdin, options.output ?? process.stdout)
  try {
    const now = memory.getPersona()
    questions.say('Six questions. Press Enter to take what stands in [brackets]. You can change all of it in the app later.\n')

    const askName = async (question: string, usual: string): Promise<string> => {
      for (;;) {
        const name = await questions.ask(question, usual)
        if (/^sk-\S{8,}/.test(name)) {
          questions.say('That looks like a key. The question for the key comes later.')
          continue
        }
        if (name.length <= LONGEST_NAME && !/\p{Cc}/u.test(name)) return name
        questions.say(`Please use at most ${LONGEST_NAME} ordinary characters.`)
      }
    }
    const name = await askName('Her name', now.agentName)
    const title = await askName('What should she call you?', now.ownerTitle)

    questions.say(`\nHer character\n${CHARACTERS.map(([, label], index) => `  ${index + 1}. ${label}`).join('\n')}`)
    const usual = CHARACTERS.findIndex(([id]) => id === now.archetype) + 1 || 1
    let character: typeof CHARACTERS[number] | undefined
    while (character === undefined) {
      character = CHARACTERS[Number(await questions.ask('Number', String(usual))) - 1]
      if (character === undefined) questions.say(`Please type a number from 1 to ${CHARACTERS.length}.`)
    }

    const key = await askKey(questions, vault, llm)
    const limit = await askLimit(questions, Number(settings.get('dailyLimitUsd') ?? vault.resolve('SOVEREIGN_DAILY_BUDGET_USD') ?? '10'))
    const domain = await askDomain(questions, chosenDomain(settings), serverAddress, options.findAddresses)

    questions.say([
      '',
      'Your answers',
      `  Her name:         ${name}`,
      `  She calls you:    ${title}`,
      `  Character:        ${character[1].split(':')[0]}`,
      `  DeepSeek key:     ${key !== undefined ? 'new' : vault.has('DEEPSEEK_API_KEY') ? 'the saved one' : 'none yet'}`,
      `  Limit per day:    ${limit === 0 ? 'none' : `$${limit}`}`,
      `  Domain:           ${domain || 'none yet'}`,
      '',
    ].join('\n'))
    if (!await questions.askYes('Save them?')) throw new SetupStopped()

    memory.updatePersona({ agentName: name, ownerTitle: title, archetype: character[0] })
    if (key !== undefined) vault.setSecret('DEEPSEEK_API_KEY', key)
    settings.set('dailyLimitUsd', limit)
    settings.set(DOMAIN_SETTING, domain)
    questions.say('Saved.')
    return { domain }
  } finally {
    questions.close()
    await kernel.shutdown()
  }
}
