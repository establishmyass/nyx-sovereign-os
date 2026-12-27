import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { totpCode, totpStep } from '@nyx-os/auth'
import { CredentialsVault, SettingsStore } from '@nyx-os/kernel'
import { readDailyLimit } from '../src/daily-limit.ts'
import { startDeepSeekStandin, type DeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'
import { startServiceStandin } from '../../forge/tests/support/service-standin.ts'
import { SetupStopped } from '../src/setup-questions.ts'
import { missingParts, runSetup, type SetupOptions } from '../src/setup.ts'

const CALENDAR = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART:20260101T090000Z\r\nDTEND:20260101T100000Z\r\nRRULE:FREQ=DAILY\r\nSUMMARY:Stand-up\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'

const PASSWORD = 'correct-horse-battery-staple'
/** What a terminal shows and a script can't know: the code of the authenticator app. */
const CODE = Symbol('code')
/** The password with its code, "I saved them", and no name. */
const OWNER: readonly (string | typeof CODE)[] = [PASSWORD, PASSWORD, CODE, '', '']

describe('nyx setup', () => {
  let homeDir: string
  let standin: DeepSeekStandin
  let web: Server
  let site: string
  let env: NodeJS.ProcessEnv

  beforeEach(async () => {
    homeDir = mkdtempSync(join(tmpdir(), 'nyx-setup-'))
    standin = await startDeepSeekStandin({ replies: () => ({ content: 'I am ready.' }) })
    web = createServer((request, response) => {
      response.end(request.url?.startsWith('/calendar') === true ? CALENDAR : JSON.stringify({ results: [{ title: 'The weather for tomorrow', url: 'https://example.com/' }] }))
    })
    await new Promise<void>((resolve) => { web.listen(0, '127.0.0.1', resolve) })
    site = `http://127.0.0.1:${(web.address() as AddressInfo).port}`
    env = { DEEPSEEK_BASE_URL: standin.baseUrl, NYX_SERVER_ADDRESS: '203.0.113.7', NYX_DOMAIN_IN_APP: 'true' }
  })
  afterEach(async () => {
    await standin.close()
    web.close()
    rmSync(homeDir, { recursive: true, force: true })
  })

  let screen = ''
  /** Type these lines, one after the other. */
  async function answer(lines: readonly (string | typeof CODE)[], more: Partial<SetupOptions> = {}): Promise<string> {
    const input = new PassThrough()
    const output = new PassThrough()
    const left = [...lines]
    screen = ''
    const type = (): void => {
      while (left.length > 0) {
        const line = left[0] as string | typeof CODE
        const secret = /Secret : ([A-Z2-7]+)/.exec(screen)?.[1]
        if (line === CODE && secret === undefined) return
        left.shift()
        input.write(`${line === CODE ? totpCode(secret ?? '', totpStep()) : line}\n`)
      }
      if (!input.writableEnded) input.end()
    }
    output.on('data', (part: Buffer) => { screen += part.toString('utf8'); type() })
    type()
    await runSetup({ homeDir, input, output, env, findAddresses: async () => ['127.0.0.1'], scryptCost: 2 ** 12, ...more })
    return screen
  }

  async function withNyx<T>(look: (os: NyxOsInstance) => T | Promise<T>): Promise<T> {
    const os = await createNyxOs({ homeDir, workspaceRoot: homeDir, port: 0, env, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    try {
      return await look(os)
    } finally {
      await os.shutdown()
    }
  }
  const readSettings = (): any => JSON.parse(readFileSync(join(homeDir, 'settings.json'), 'utf8'))

  it('a first server install asks only for the domain and reserves sign-in for the owner link', async () => {
    const temporary = mkdtempSync(join(tmpdir(), 'nyx-claim-'))
    try {
      env.NYX_CLAIM_DIR = temporary
      const shown = await answer(['mine.example.test', 'n'], { part: 'domain', firstInstall: true })
      expect(shown).toContain('Your domain')
      expect(shown).not.toMatch(/Choose a password|AI provider|#claim=/)
      expect(await missingParts({ homeDir, env })).toEqual(['a password', 'an AI model'])
      await withNyx(os => {
        expect(os.auth.isSetUp).toBe(false)
        expect(os.auth.firstLink()).toMatch(/^https:\/\/mine\.example\.test\/#claim=[\w-]{43}$/)
      })
      await answer(OWNER, { part: 'password' })
      await withNyx(os => {
        expect(os.auth.isSetUp).toBe(true)
        expect(os.auth.firstLink()).toBeUndefined()
      })
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  it('a later domain change on a pre-existing home never enables first-owner links', async () => {
    env.NYX_CLAIM_DIR = homeDir
    await answer([], { part: 'domain', value: 'before.example.test' })
    await answer([], { part: 'domain', value: 'after.example.test', firstInstall: true })
    await withNyx(os => expect(os.auth.firstLink()).toBeUndefined())
  })

  it('asks for the domain and the password first, then for the rest, tries each for real, and saves it', async () => {
    await answer([
      // Neither the domain nor the password can be left out.
      '', 'my server', 'https://Nyx.Localhost/', 'n',
      '', 'short', PASSWORD, 'something else', PASSWORD, PASSWORD, '', '000000', CODE, '', 'Sam',
      '1', 'refused-key', 'standin-key', '7,5',
      '6', 'my search', site,
      '3',
      '6', `${site}/calendar.ics`, '',
      '',
      '',
    ])
    expect(screen.indexOf('She needs a domain here')).toBeLessThan(screen.indexOf('She needs a password'))
    expect(screen).toMatch(/\[01\/07\] Domain[\s\S]*\[02\/07\] Password[\s\S]*\[03\/07\] AI model/)
    expect(screen).toContain('These two are not the same')
    expect(screen).toContain('That code doesn\'t match')
    expect(screen).toContain('Your password and your authenticator app work.')
    expect(screen.match(/[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}(?= )/g)).toHaveLength(10)
    expect(screen).not.toContain(PASSWORD)
    expect(screen).toContain('Please type only the hostname')
    expect(screen).toContain('Value / IP  : 203.0.113.7')
    expect(screen).toContain('leads to 127.0.0.1, but this server has 203.0.113.7')
    expect(screen).toContain('https://platform.deepseek.com/api_keys')
    expect(screen).toContain('DeepSeek refuses this key')
    expect(screen).toContain('DeepSeek answers, and your key works.')
    expect(screen).toContain('This model will handle all roles without fallback.')
    expect(standin.requests.at(-1)).toMatchObject({ model: 'deepseek-flash', reasoning_effort: 'max' })
    expect(screen).toContain('An address starts with http')
    expect(screen).toContain('The first page that she found: The weather for tomorrow')
    expect(screen).toContain('Turbo: from now on.')
    expect(screen).toContain('next in your calendar: Stand-up')
    expect(screen).toMatch(/Domain\s+nyx\.localhost[\s\S]*AI model\s+DeepSeek[\s\S]*Web search\s+Your own SearXNG server[\s\S]*What she may do\s+Turbo/)

    expect(screen).not.toContain('standin-key')
    const stored = readFileSync(join(homeDir, 'vault.enc.json'), 'utf8')
    expect(stored).not.toContain('standin-key')
    expect(statSync(join(homeDir, 'vault.enc.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(homeDir, 'settings.json')).mode & 0o777).toBe(0o600)
    expect(readSettings()).toMatchObject({
      domain: 'nyx.localhost',
      dailyLimitUsd: 7.5,
      autonomyPreset: 'turbo',
      outsideSteps: 'go',
      setup: { isOlder: false, isFinished: true, passed: ['you'], checks: { model: { state: 'works' }, search: { state: 'works' }, accounts: { state: 'works' } } },
    })
    await withNyx((os) => {
      expect(os.memory.getPersona().ownerTitle).toBe('Sam')
      expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(7.5)
      for (const entry of os.router.listRoleRoutes()) expect(entry).toMatchObject({
        primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-flash', effort: 'max', isByHand: true,
      })
      expect(os.forge.accounts.list()).toHaveLength(1)
    })
  })

  it('keeps a password exactly as it was typed, also with a space at its end', async () => {
    const password = ' quiet moon over water '
    await answer([password, password, CODE, '', ''], { part: 'password' })
    await withNyx(async (os) => {
      await os.listen()
      const secret = /Secret : ([A-Z2-7]+)/.exec(screen)?.[1] ?? ''
      const signIn = (word: string): Promise<number> => fetch(`${os.http.baseUrl}/api/auth/sign-in`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin: os.http.baseUrl },
        body: JSON.stringify({ password: word, code: totpCode(secret, totpStep() + 1) }),
      }).then(res => res.status)
      expect(await signIn(password.trim())).toBe(401)
      expect(await signIn(password)).toBe(200)
    })
  })

  it('says what is missing until there is a domain, an owner, and a model or the choice to go without one', async () => {
    expect(await missingParts({ homeDir, env })).toEqual(['a domain', 'a password', 'an AI model'])
    await expect(answer(['nyx.localhost', 'n'])).rejects.toThrow(SetupStopped)
    expect(await missingParts({ homeDir, env })).toEqual(['a password', 'an AI model'])
    // The next time goes on where the owner left, and an empty line leaves out what may be left out.
    await answer([...OWNER, '', '', '', '', '', ''])
    expect(screen).not.toContain('[01/07]')
    expect(await missingParts({ homeDir, env })).toEqual([])
    expect(readSettings()).toMatchObject({ domain: 'nyx.localhost', setup: { isFinished: true, passed: ['you', 'model'] } })
    // Nothing was chosen here, so nothing is written down as a choice.
    expect(readSettings()).not.toHaveProperty('autonomyPreset')
    expect(readSettings()).not.toHaveProperty('dailyLimitUsd')
  })

  it('takes the domain from the server\'s own settings, but not the one from their example', async () => {
    expect(await missingParts({ homeDir, env: { ...env, NYX_PUBLIC_URL: 'https://nyx.example.org' } })).not.toContain('a domain')
    for (const url of ['https://agent.example.com', 'https://localhost', 'http://localhost:3080']) expect(await missingParts({ homeDir, env: { ...env, NYX_PUBLIC_URL: url } })).toContain('a domain')
  })

  it('takes a model that the owner added in the app for one, and leaves it alone', async () => {
    await withNyx((os) => {
      os.router.upsertCustomProvider({ id: 'at-home', name: 'My own model', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', models: ['small'] })
      os.router.setRoleRoute('coordinator', { primaryRoute: 'at-home/small' })
    })
    expect(await missingParts({ homeDir, env })).toEqual(['a domain', 'a password'])
    await answer([''], { part: 'model' })
    await withNyx((os) => {
      expect(os.router.resolveRolePlan('coordinator').primaryRoute).toBe('at-home/small')
      os.router.removeCustomProvider('at-home')
    })
    // Keeping it was no choice to go without one.
    expect(await missingParts({ homeDir, env })).toContain('an AI model')
  })

  it('needs no domain on the owner\'s own computer', async () => {
    await answer(['', ...OWNER, '', '', '', '', '', ''], { env: { ...env, NYX_DOMAIN_IN_APP: '' } })
    expect(screen).not.toContain('A record')
    expect(screen).toMatch(/Domain\s+only this computer/)
  })

  it('takes the domain without a question where nobody can be asked, and nothing else', async () => {
    await answer([], { part: 'domain', value: 'https://Nyx.Example.org/' })
    expect(readSettings().domain).toBe('nyx.example.org')
    await expect(answer([], { part: 'domain', value: 'my server' })).rejects.toThrow('nyx.example.com')
    await expect(answer([], { part: 'model', value: 'sk-a-key' })).rejects.toThrow('Only the domain')
    await expect(answer([], { part: 'telegram' })).rejects.toThrow('domain, password, model, search, autonomy, mail, plugins')
  })

  it('keeps every choice of the owner when the preset changes, says so, and changes nothing for "Keep it"', async () => {
    const policy = { messages: 'deny', money: 'deny', 'own-requests': 'deny', sharing: 'ask' }
    new SettingsStore(join(homeDir, 'settings.json')).set('policy', policy)
    new SettingsStore(join(homeDir, 'settings.json')).set('outsideSteps', 'go')
    const before = readSettings()
    await answer([''], { part: 'autonomy' })
    expect(readSettings()).toEqual(before)
    await answer(['3'], { part: 'autonomy' })
    expect(screen).toContain('Never: Send mail, messages and posts in your name; Buy, book and pay on websites; Approve something she proposed herself.')
    expect(screen).toContain('Ask: Make a link that anybody can open.')
    expect(readSettings()).toMatchObject({ policy, autonomyPreset: 'turbo' })
  })

  it('knows a daily limit of the owner from the one that the setup once wrote by itself', () => {
    const limit = (saved: unknown, inEnv?: string): number => {
      const settings = new SettingsStore()
      if (saved !== undefined) settings.set('dailyLimitUsd', saved)
      return readDailyLimit(settings, new CredentialsVault({ homeDir, env: { SOVEREIGN_DAILY_BUDGET_USD: inEnv } }))
    }
    expect(limit(undefined)).toBe(0)
    expect(limit(undefined, '10')).toBe(0)
    expect(limit(undefined, '25')).toBe(25)
    expect(limit(10, '10')).toBe(10)
    expect(limit(0, '25')).toBe(0)
  })

  it('goes to one part at once when everything is there', async () => {
    await answer(['nyx.localhost', 'n', ...OWNER, '1', 'standin-key', '3', '', '', '', '', ''])
    await answer(['perhaps', '8', '1', 'nyx.example.org', 'n', ''])
    expect(screen).not.toContain('[01/07]')
    expect(screen).toContain('Please type a number from 1 to 7')
    expect(screen).toMatch(/AI model\s+DeepSeek/)
    expect(readSettings()).toMatchObject({ domain: 'nyx.example.org', dailyLimitUsd: 3 })
  })

  it('adds a plugin with its token, and a program only after the owner saw its command', async () => {
    const notes = await startServiceStandin({ token: 'right-token' })
    const signIn = await startServiceStandin()
    try {
      await answer(['3', notes.address, 'wrong-token', '3', notes.address, 'right-token', '3', signIn.address, '', '3', 'KEY=<YOUR_KEY> npx some-plugin', '', 'a-key-1234', 'n', ''], { part: 'plugins' })
      expect(screen).toContain('or refused this one')
      expect(screen).toContain('is connected, with 2 tools.')
      expect(screen).toContain('in your browser. Add it in her app')
      expect(screen).toContain('npx some-plugin')
      expect(screen).not.toContain('right-token')
      expect(screen).not.toContain('a-key-1234')
      await withNyx((os) => { expect(os.forge.listMcpServers()).toHaveLength(1) })
    } finally {
      await notes.close()
      await signIn.close()
    }
  })

  it('keeps what worked when the owner leaves in the middle', async () => {
    await expect(answer(['nyx.localhost', 'n', ...OWNER, '1', 'standin-key', '3'])).rejects.toThrow(SetupStopped)
    await withNyx((os) => {
      expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(3)
    })
  })

  it('saves nothing when a provider cannot verify the key', async () => {
    await standin.close()
    await answer(['1', 'standin-key'], { part: 'model' })
    expect(screen).toContain('Nothing was saved.')
    await withNyx(os => expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBeUndefined())
  })

  it('rotates a verified key without overwriting an existing role or replacing it on failure', async () => {
    await answer(['1', 'standin-key', 'ten', '-1', '0'], { part: 'model' })
    expect(screen).toContain('Please type a number, for example 10.')
    const roles = await withNyx(os => {
      os.router.setRoleRoute('researcher', { primaryRoute: 'google/gemini-4-neon', effort: 'high', isByHand: true })
      return os.router.listRoleRoutes()
    })
    await answer(['1', 'standin-key', '0'], { part: 'model' })
    expect(screen).toContain('Your model settings will stay the same.')
    await standin.close()
    await answer(['1', 'unverified-key'], { part: 'model' })
    await withNyx((os) => {
      expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
      expect(os.router.listRoleRoutes()).toEqual(roles)
    })
  })
})
