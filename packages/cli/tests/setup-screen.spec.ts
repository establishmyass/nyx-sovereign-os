import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SettingsStore } from '@nyx-os/kernel'
import { STANDIN_TOKEN, startTelegramStandin } from '../../channels/tests/support/telegram-standin.ts'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('setting her up in the app', () => {
  let folder: string
  let standin: DeepSeekStandin
  let os: NyxOsInstance
  let replies: StandinReply[]
  const servers: Server[] = []

  const headers = { authorization: 'Bearer app-token-0123456789' }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()
  const stepOf = async (id: string): Promise<any> => (await get('/api/setup')).steps.find((step: { id: string }) => step.id === id)
  async function boot(env: NodeJS.ProcessEnv = {}): Promise<void> {
    os = await createNyxOs({
      homeDir: join(folder, 'home'), workspaceRoot: folder, port: 0, authToken: 'app-token-0123456789',
      env: { DEEPSEEK_BASE_URL: standin.baseUrl.replace('127.0.0.1', 'localhost'), ...env },
      enableTelegramPolling: env.NYX_TEST_TELEGRAM === 'on', watchdogIntervalMs: 0, schedulerIntervalMs: 0,
    })
    await os.listen()
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-setup-screen-'))
    replies = []
    standin = await startDeepSeekStandin({ replies: () => replies.shift() ?? { content: 'Hello Sam, I am ready.' } })
  })
  afterEach(async () => {
    await os.shutdown()
    await standin.close()
    for (const server of servers.splice(0)) server.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('counts a model only after it said something, and never keeps a key that was refused', async () => {
    await boot()
    expect((await get('/api/setup/notice')).notice).toMatchObject({ step: 'model', kind: 'missing' })
    const setup = await get('/api/setup')
    expect(setup.steps.map((step: { id: string }) => step.id)).toEqual(['you', 'model', 'search', 'accounts', 'telegram', 'more', 'asks', 'phone', 'first'])
    const deepseek = setup.model.providers[0]
    expect(deepseek).toMatchObject({ id: 'deepseek', key: 'DEEPSEEK_API_KEY', page: 'https://platform.deepseek.com/api_keys', configured: false })
    expect(deepseek.dayUsd).toBeGreaterThan(0.05)
    expect(deepseek.dayUsd).toBeLessThan(0.2)

    const refused = await post('/api/setup/key', { name: 'DEEPSEEK_API_KEY', value: 'an-old-key' })
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('DeepSeek refused the key') })
    expect(os.vault.has('DEEPSEEK_API_KEY')).toBe(false)

    const works = await post('/api/setup/key', { name: 'DEEPSEEK_API_KEY', value: 'standin-key' })
    expect(works.step).toMatchObject({ state: 'works', said: 'Hello Sam, I am ready.' })
    expect(await stepOf('model')).toMatchObject({ state: 'works', words: 'DeepSeek answers, and your key works.' })
    expect(JSON.stringify(await get('/api/setup'))).not.toContain('standin-key')

    // A key from another provider makes that one answer.
    expect((await post('/api/setup/key', { name: 'PATH', value: 'x' })).ok).toBe(false)
    expect((await post('/api/setup/key', { name: 'DEEPSEEK_API_KEY', value: 'with a space' })).ok).toBe(false)
  })

  it('has an address that no other page takes', async () => {
    await boot()
    for (const path of ['/what-works', '/what-works?step=model']) {
      const page = await fetch(`${os.http.baseUrl}${path}`, { headers, redirect: 'manual' })
      expect(page.status).toBe(200)
      expect(await page.text()).toContain('id="app"')
    }
  })

  it('doesn\'t take the usual settings of a server for a model', async () => {
    await boot({ SOVEREIGN_PC_LLM_URL: '', SOVEREIGN_PC_LLM_MODEL: 'qwen4-32b', SOVEREIGN_PC_LLM_API_KEY: 'local-pc', DEEPSEEK_API_KEY: '' })
    expect(await stepOf('model')).toMatchObject({ state: 'missing' })
    expect((await get('/api/setup/notice')).notice).toMatchObject({ step: 'model', kind: 'missing' })
  })

  it('keeps a key whose account is empty, and says what is missing', async () => {
    await boot()
    replies = [{ status: 402, errorMessage: 'Insufficient Balance' }]
    const answer = await post('/api/setup/key', { name: 'DEEPSEEK_API_KEY', value: 'standin-key' })
    expect(answer.step).toMatchObject({ state: 'broken', words: expect.stringContaining('no money left') })
    expect(os.vault.has('DEEPSEEK_API_KEY')).toBe(true)
    expect((await get('/api/setup/notice')).notice).toMatchObject({ step: 'model', kind: 'broken' })
    // With money on the account, the next try finds it.
    expect((await post('/api/setup/check', { id: 'model' })).step.state).toBe('works')
    expect((await get('/api/setup/notice')).notice).toMatchObject({ kind: 'open' })
  })

  it('notices when a key that worked is refused in a chat, and when it works again', async () => {
    await boot({ DEEPSEEK_API_KEY: 'standin-key' })
    expect((await stepOf('model')).state).toBe('untried')
    await post('/api/setup/check', { id: 'model' })
    await post('/api/setup/finish')
    expect((await get('/api/setup/notice')).notice).toBeNull()
    replies = [{ status: 401, errorMessage: 'Authentication Fails' }, { status: 401, errorMessage: 'Authentication Fails' }]
    await expect(os.agent.chat({ message: 'Hi', sessionId: 's' })).rejects.toThrow('DeepSeek refused the key')
    expect((await get('/api/setup/notice')).notice).toMatchObject({ step: 'model', kind: 'broken' })
    await os.agent.chat({ message: 'Hi again', sessionId: 's' })
    expect((await get('/api/setup/notice')).notice).toBeNull()
  })

  it('tries the search for real, and says when it only works by luck', async () => {
    await boot()
    let status = 403
    const searx = createServer((_request, response) => { response.writeHead(status); response.end(JSON.stringify({ results: [{ title: 'Weather for tomorrow', url: 'https://weather.example/' }] })) })
    servers.push(searx)
    await new Promise<void>(resolve => searx.listen(0, '127.0.0.1', resolve))
    const value = `http://127.0.0.1:${(searx.address() as AddressInfo).port}`
    expect(await post('/api/setup/key', { name: 'SEARXNG_URL', value })).toMatchObject({ ok: false, error: expect.stringContaining('format "json"') })
    expect(os.vault.has('SEARXNG_URL')).toBe(false)
    status = 200
    expect((await post('/api/setup/key', { name: 'SEARXNG_URL', value })).step).toMatchObject({ state: 'works', words: 'It works, with your own search server.', said: 'Weather for tomorrow' })
    expect(await stepOf('search')).toMatchObject({ state: 'works' })
  })

  it('says on the first screen when the owner\'s search service no longer takes the key, and which one answers instead', async () => {
    await boot({ DEEPSEEK_API_KEY: 'standin-key', TAVILY_API_KEY: 'an-old-key-of-tavily' })
    const real = globalThis.fetch
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => String(input).includes('api.tavily.com') ? new Response('no', { status: 401 })
      : String(input).includes('api.keenable.ai') ? Response.json({ results: [{ title: 'Tea', url: 'https://tea.example/', snippet: 'Green' }] }) : real(input, init))
    try {
      expect((await os.tools.invoke('web_search', { query: 'tea' }, { sessionId: 's', actor: 'owner' })).output).toContain('Tavily refused the key.')
      expect((await get('/api/setup/notice')).notice).toEqual({ step: 'search', kind: 'broken', words: 'Tavily refused the key. She asks Keenable in its place.' })
      expect((await get('/api/nyx')).search.find((item: { id: string }) => item.id === 'tavily')).toMatchObject({ trouble: 'Tavily refused the key.' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('remembers what the owner chose, and asks a server from before for nothing', async () => {
    await boot({ DEEPSEEK_API_KEY: 'standin-key', NYX_DOMAIN_IN_APP: 'true', NYX_SERVER_ADDRESS: '203.0.113.7', NYX_PUBLIC_URL: 'http://localhost:3080' })
    expect((await get('/api/setup')).you).toMatchObject({ isChosen: false })
    await post('/api/setup/you', { ownerTitle: ' Sam ' })
    expect(os.memory.getPersona().ownerTitle).toBe('Sam')
    // Leaving a field empty changes nothing.
    await post('/api/setup/you', { ownerTitle: '' })
    const setup = await get('/api/setup')
    expect(setup.you).toMatchObject({ ownerTitle: 'Sam', isChosen: true })
    expect(setup.phone).toMatchObject({ canChange: true, domain: '', serverAddress: '203.0.113.7', qr: '' })
    expect(await stepOf('phone')).toMatchObject({ state: 'missing' })
    expect(await stepOf('accounts')).toMatchObject({ state: 'missing' })
    await post('/api/setup/hide')
    expect((await get('/api/setup/notice')).notice).toBeNull()

    // A server that was in use before this setup existed.
    os.kernel.require<SettingsStore>('settings').set('setup', undefined)
    await os.agent.chat({ message: 'Hi', sessionId: 's' })
    expect((await get('/api/setup/notice')).notice).toMatchObject({ kind: 'look' })
    expect((await get('/api/setup')).you.isChosen).toBe(true)
    await post('/api/setup/check', { id: 'model' })
    expect((await get('/api/setup')).you.isChosen).toBe(true)
  })

  it('gives her address as a picture for the phone', async () => {
    await boot({ NYX_PUBLIC_URL: 'https://nyx.example.com' })
    const { phone } = await get('/api/setup')
    expect(phone.url).toBe('https://nyx.example.com')
    expect(phone.qr).toMatch(/^<svg /)
    expect(await stepOf('phone')).toMatchObject({ state: 'works', words: 'Your phone reaches her at nyx.example.com.' })
  })

  it('connects Telegram with the token and one press on Start, and answers nobody else', async () => {
    const telegram = await startTelegramStandin()
    try {
      await boot({ TELEGRAM_API_URL: telegram.url })
      expect(await stepOf('telegram')).toMatchObject({ state: 'missing' })
      expect(await post('/api/setup/telegram', { token: '123456:AAE-a-token-of-somebody-else' })).toMatchObject({ ok: false, error: expect.stringContaining('doesn\'t know this token') })
      const bot = await post('/api/setup/telegram', { token: STANDIN_TOKEN })
      expect(bot).toMatchObject({ bot: 'luna_test_bot', link: expect.stringMatching(/^https:\/\/t\.me\/luna_test_bot\?start=[\w-]{24}$/) })
      expect(os.vault.has('TELEGRAM_BOT_TOKEN')).toBe(false)

      const waiting = post('/api/setup/telegram/wait', { id: bot.id })
      telegram.write(666, '/start')
      const word = bot.link.split('=')[1]
      telegram.write(666, `/start ${word}`, -100)
      telegram.write(4242, `/start ${word}`)
      let step = (await waiting).step
      while (step === null) step = (await post('/api/setup/telegram/wait', { id: bot.id })).step
      expect(step).toMatchObject({ state: 'works', words: 'Write to her at @luna_test_bot. She answers only you.' })
      expect(os.vault.resolve('TELEGRAM_ALLOWED_USER_IDS')).toBe('4242')
      expect(telegram.sent).toEqual([{ chatId: '4242', text: expect.stringContaining('I answer only you') }])
      expect(await stepOf('telegram')).toMatchObject({ state: 'works' })
      expect((await post('/api/setup/telegram/wait', { id: bot.id })).ok).toBe(false)
      expect(JSON.stringify(await get('/api/setup'))).not.toContain(STANDIN_TOKEN)
    } finally {
      await telegram.close()
    }
  })

  it('lets one more account in with the bot that she listens to already', async () => {
    const telegram = await startTelegramStandin()
    try {
      await boot({ TELEGRAM_API_URL: telegram.url, TELEGRAM_BOT_TOKEN: STANDIN_TOKEN, TELEGRAM_ALLOWED_USER_IDS: '4242', NYX_TEST_TELEGRAM: 'on' })
      const bot = await post('/api/setup/telegram')
      const waiting = post('/api/setup/telegram/wait', { id: bot.id })
      telegram.write(77, `/start ${bot.link.split('=')[1]}`)
      expect((await waiting).step).toMatchObject({ state: 'works' })
      expect(os.vault.resolve('TELEGRAM_ALLOWED_USER_IDS')).toBe('4242,77')
    } finally {
      await telegram.close()
    }
  })
})
