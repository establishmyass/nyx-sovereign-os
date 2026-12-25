import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { STANDIN_TOKEN, startTelegramStandin, type TelegramStandin } from '../../channels/tests/support/telegram-standin.ts'
import { startDeepSeekStandin, type DeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'
import { startServiceStandin } from '../../forge/tests/support/service-standin.ts'
import { SetupStopped, runSetup } from '../src/setup.ts'

/** Leave out every part, and be done. */
const NOTHING = Array.from({ length: 11 }, () => '')
const CALENDAR = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART:20260101T090000Z\r\nDTEND:20260101T100000Z\r\nRRULE:FREQ=DAILY\r\nSUMMARY:Stand-up\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'

describe('nyx setup', () => {
  let homeDir: string
  let standin: DeepSeekStandin
  let telegram: TelegramStandin
  let web: Server
  let site: string
  let env: NodeJS.ProcessEnv

  beforeEach(async () => {
    homeDir = mkdtempSync(join(tmpdir(), 'nyx-setup-'))
    standin = await startDeepSeekStandin({ replies: () => ({ content: 'I am ready.' }) })
    telegram = await startTelegramStandin()
    // One server that is a search service and a calendar.
    web = createServer((request, response) => {
      response.end(request.url?.startsWith('/calendar') === true ? CALENDAR : JSON.stringify({ results: [{ title: 'The weather for tomorrow', url: 'https://example.com/' }] }))
    })
    await new Promise<void>((resolve) => { web.listen(0, '127.0.0.1', resolve) })
    site = `http://127.0.0.1:${(web.address() as AddressInfo).port}`
    env = { DEEPSEEK_BASE_URL: standin.baseUrl, TELEGRAM_API_URL: telegram.url, NYX_SERVER_ADDRESS: '203.0.113.7' }
  })
  afterEach(async () => {
    await standin.close()
    await telegram.close()
    web.close()
    rmSync(homeDir, { recursive: true, force: true })
  })

  /** Answer the questions line by line, and return all that the screen showed. */
  async function answer(...lines: string[]): Promise<string> {
    const input = new PassThrough()
    const output = new PassThrough()
    let screen = ''
    output.on('data', (part: Buffer) => {
      screen += part.toString('utf8')
      // The owner opens the link on the phone and presses Start. Before that a stranger tries it without the word.
      const word = /t\.me\/luna_test_bot\?start=([\w-]+)/.exec(part.toString('utf8'))?.[1]
      if (word === undefined) return
      telegram.write(666, '/start')
      telegram.write(666, `/start ${word}`, -100)
      telegram.write(4242, `/start ${word}`)
    })
    input.end(lines.map(line => `${line}\n`).join(''))
    await runSetup({ homeDir, input, output, env, findAddresses: async () => ['127.0.0.1'] })
    return screen
  }
  async function withNyx<T>(look: (os: NyxOsInstance) => T): Promise<T> {
    const os = await createNyxOs({ homeDir, workspaceRoot: homeDir, env, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    try {
      return look(os)
    } finally {
      await os.shutdown()
    }
  }
  const readSettings = (): any => JSON.parse(readFileSync(join(homeDir, 'settings.json'), 'utf8'))

  it('offers every part, tries each for real, and saves it where the app reads it', async () => {
    // A clock on the wall in Chicago now, such as 9:40 and PM.
    const [clock = '', half = ''] = new Date().toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).split(/\s/)
    const screen = await answer(
      'Sam',
      '1', 'refused-key', 'standin-key', '7,5',
      '5', 'my search', site,
      'no-token', STANDIN_TOKEN, 'late', clock, `${clock} ${half}`,
      '6', `${site}/calendar.ics`, '',
      '9', '1 2, 1',
      '',
      '3',
      '2',
      'my server', 'https://Nyx.Localhost/', 'n',
      '',
    )
    expect(screen).toContain('https://platform.deepseek.com/api_keys')
    expect(screen).toContain('DeepSeek refuses this key')
    expect(screen).toContain('She says: I am ready.')
    expect(screen).toContain('An address starts with http')
    expect(screen).toContain('The first page that she found: The weather for tomorrow')
    expect(screen).toContain('That is not a token from @BotFather')
    expect(screen).toContain('It works, Sam. She wrote to you there')
    expect(telegram.sent).toEqual([{ chatId: '4242', text: expect.stringContaining('I answer only you') }])
    expect(screen).toContain('hours and minutes')
    expect(screen).toContain('add AM or PM')
    expect(screen).toMatch(new RegExp(`So it is \\w{3}, \\w{3} \\d+, \\d{4}, \\d+:\\d\\d [AP]M for you`))
    expect(readSettings().timeZone).toMatch(/^Etc\/GMT\+[56]$/)
    expect(screen).toContain('next in your calendar: Stand-up')
    expect(screen).toContain('type only the name')
    expect(screen).toContain('Value: 203.0.113.7')
    expect(screen).toContain('leads to 127.0.0.1, but this server has 203.0.113.7')
    // The list at the end names what is set up now.
    expect(screen).toMatch(/AI model +DeepSeek[\s\S]*Web search +Your own SearXNG server[\s\S]*Telegram +your own bot[\s\S]*Skills +Go through my mail, Plan my day[\s\S]*More that she can do +Smart home[\s\S]*Before she writes to others +Go ahead[\s\S]*Her address +nyx\.localhost/)

    expect(screen).not.toContain('standin-key')
    expect(screen).not.toContain(STANDIN_TOKEN)
    const stored = readFileSync(join(homeDir, 'vault.enc.json'), 'utf8')
    expect(stored).not.toContain('standin-key')
    expect(statSync(join(homeDir, 'vault.enc.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(homeDir, 'settings.json')).mode & 0o777).toBe(0o600)
    expect(readSettings()).toMatchObject({ domain: 'nyx.localhost', dailyLimitUsd: 7.5, outsideSteps: 'go', setup: { isOlder: false, passed: ['you', 'asks'], checks: { model: { state: 'works' }, search: { state: 'works' }, accounts: { state: 'works' } } } })
    await withNyx((os) => {
      expect(os.memory.getPersona().ownerTitle).toBe('Sam')
      expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
      expect(os.vault.resolve('TELEGRAM_ALLOWED_USER_IDS')).toBe('4242')
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(7.5)
      expect(os.forge.accounts.list()).toHaveLength(1)
      expect(os.agent.listSkills().map(skill => skill.name)).toEqual(['Go through my mail', 'Plan my day'])
    })
  })

  it('leaves everything as it was when the owner only presses Enter, and doesn\'t count as undone', async () => {
    const screen = await answer(...NOTHING)
    expect(screen.match(/not set up/g)).toHaveLength(8)
    expect(readSettings()).toMatchObject({ domain: '', outsideSteps: 'ask', setup: { isOlder: false } })
    await withNyx((os) => {
      expect(os.vault.has('DEEPSEEK_API_KEY')).toBe(false)
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(10)
    })
  })

  it('goes to one part at once when something is set up already', async () => {
    await answer('', '1', 'standin-key', '3', '', '', '', '', '', '', '', '', '')
    const screen = await answer('perhaps', '10', '1', '1', '', '', '9', 'nyx.localhost', 'n', '')
    expect(screen).not.toContain('What should she call you')
    expect(screen).toContain('Please type a number from 1 to 9')
    expect(screen).toMatch(/AI model +DeepSeek/)
    expect(readSettings()).toMatchObject({ domain: 'nyx.localhost', dailyLimitUsd: 3 })
  })

  it('adds a plugin with its token, and a program only after the owner saw its command', async () => {
    await answer(...NOTHING)
    const notes = await startServiceStandin({ token: 'right-token' })
    const signIn = await startServiceStandin()
    try {
      const screen = await answer('6', '3', notes.address, 'wrong-token', '3', notes.address, 'right-token', '3', signIn.address, '', '3', 'KEY=<YOUR_KEY> npx some-plugin', '', 'a-key-1234', 'n', '', '')
      expect(screen).toContain('or refused this one')
      expect(screen).toContain('is connected, with 2 tools.')
      expect(screen).toContain('in your browser. Add it in her app')
      expect(screen).toContain('npx some-plugin')
      expect(screen).toMatch(/Plugins +Plugin/)
      expect(screen).not.toContain('right-token')
      expect(screen).not.toContain('a-key-1234')
      await withNyx((os) => { expect(os.forge.listMcpServers()).toHaveLength(1) })
    } finally {
      await notes.close()
      await signIn.close()
    }
  })

  it('keeps what worked when the owner leaves in the middle', async () => {
    await expect(answer('Sam', '1', 'standin-key', '3')).rejects.toThrow(SetupStopped)
    await withNyx((os) => {
      expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(3)
    })
  })

  it('keeps a key that can\'t be tried right now, and says so', async () => {
    await standin.close()
    const screen = await answer('', '1', 'standin-key', 'ten', '-1', '0', '', '', '', '', '', '', '', '', '')
    expect(screen).toContain('can\'t reach DeepSeek right now')
    expect(screen).toContain('Please type a number, for example 10.')
    await withNyx((os) => {
      expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(0)
    })
  })
})
