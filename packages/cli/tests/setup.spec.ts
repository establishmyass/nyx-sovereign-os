import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startDeepSeekStandin, type DeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'
import { startServiceStandin } from '../../forge/tests/support/service-standin.ts'
import { SetupStopped, runSetup } from '../src/setup.ts'

/** Leave out every part (name + 6 streamlined steps + final menu exit), and be done. */
const NOTHING = Array.from({ length: 8 }, () => '')
const CALENDAR = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART:20260101T090000Z\r\nDTEND:20260101T100000Z\r\nRRULE:FREQ=DAILY\r\nSUMMARY:Stand-up\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'

describe('nyx setup (streamlined 6-step TUI + 4-tier autonomy)', () => {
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
    env = { DEEPSEEK_BASE_URL: standin.baseUrl, NYX_SERVER_ADDRESS: '203.0.113.7' }
  })
  afterEach(async () => {
    await standin.close()
    web.close()
    rmSync(homeDir, { recursive: true, force: true })
  })

  async function answer(...lines: string[]): Promise<string> {
    const input = new PassThrough()
    const output = new PassThrough()
    let screen = ''
    output.on('data', (part: Buffer) => { screen += part.toString('utf8') })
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

  it('offers the 6 streamlined parts with 4-tier autonomy, tries each for real, and saves it', async () => {
    const screen = await answer(
      'Sam',
      '1', 'refused-key', 'standin-key', '7,5',
      '6', 'my search', site,
      '6', `${site}/calendar.ics`, '',
      '',
      '3',
      'my server', 'https://Nyx.Localhost/', 'n',
      '',
    )
    expect(screen).toContain('NYX SOVEREIGN OS')
    expect(screen).toContain('https://platform.deepseek.com/api_keys')
    expect(screen).toContain('DeepSeek refuses this key')
    expect(screen).toContain('She says: I am ready.')
    expect(screen).toContain('An address starts with http')
    expect(screen).toContain('The first page that she found: The weather for tomorrow')
    expect(screen).toContain('next in your calendar: Stand-up')
    expect(screen).toContain('Autonomy set to Turbo.')
    expect(screen).toContain('type only the name')
    expect(screen).toContain('Value: 203.0.113.7')
    expect(screen).toContain('leads to 127.0.0.1, but this server has 203.0.113.7')
    expect(screen).toMatch(/AI model +DeepSeek[\s\S]*Web search +Your own SearXNG server[\s\S]*Autonomy & permissions +Turbo[\s\S]*Her address +nyx\.localhost/)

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
      setup: { isOlder: false, passed: ['you', 'asks'], checks: { model: { state: 'works' }, search: { state: 'works' }, accounts: { state: 'works' } } },
    })
    await withNyx((os) => {
      expect(os.memory.getPersona().ownerTitle).toBe('Sam')
      expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(7.5)
      expect(os.forge.accounts.list()).toHaveLength(1)
    })
  })

  it('leaves everything as it was when the owner only presses Enter, and defaults to ask-first', async () => {
    const screen = await answer(...NOTHING)
    expect(screen.match(/not set up/g)).toHaveLength(5)
    expect(readSettings()).toMatchObject({ domain: '', autonomyPreset: 'ask-first', outsideSteps: 'ask', setup: { isOlder: false } })
    await withNyx((os) => {
      expect(os.vault.has('DEEPSEEK_API_KEY')).toBe(false)
    })
  })

  it('goes to one part at once when something is set up already', async () => {
    await answer('', '1', 'standin-key', '3', '', '', '', '', '', '')
    const screen = await answer('perhaps', '7', '1', '1', '', '', '6', 'nyx.localhost', 'n', '')
    expect(screen).not.toContain('What should she call you')
    expect(screen).toContain('Please type a number from 1 to 6')
    expect(screen).toMatch(/AI model +DeepSeek/)
    expect(readSettings()).toMatchObject({ domain: 'nyx.localhost', dailyLimitUsd: 3 })
  })

  it('adds a plugin with its token, and a program only after the owner saw its command', async () => {
    await answer(...NOTHING)
    const notes = await startServiceStandin({ token: 'right-token' })
    const signIn = await startServiceStandin()
    try {
      const screen = await answer('4', '3', notes.address, 'wrong-token', '3', notes.address, 'right-token', '3', signIn.address, '', '3', 'KEY=<YOUR_KEY> npx some-plugin', '', 'a-key-1234', 'n', '', '')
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
    const screen = await answer('', '1', 'standin-key', 'ten', '-1', '0', '', '', '', '', '', '')
    expect(screen).toContain('can\'t reach DeepSeek right now')
    expect(screen).toContain('Please type a number, for example 10.')
    await withNyx((os) => {
      expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(0)
    })
  })
})
