import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SettingsStore } from '@nyx-os/kernel'
import { STANDIN_TOKEN, startTelegramStandin } from '../../channels/tests/support/telegram-standin.ts'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { startClaude, startGemini } from '../../llm/tests/support/strict-standins.ts'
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

  it('checks just one chosen model, pins every role and reopens without another paid probe', async () => {
    await boot()
    const { providers, first } = await get('/api/setup/models')
    expect(first).toBe(true)
    const openai = providers.find((provider: { id: string }) => provider.id === 'openai')
    expect(openai.models.find((model: { id: string }) => model.id === 'gpt-6.3-astra')).toMatchObject({
      input: 8, output: 40, longContext: { fromInputTokens: 272_001, input: 16, output: 60 },
    })
    const { recipient } = providers.find((provider: { id: string }) => provider.id === 'deepseek')
    const choice = { provider: 'deepseek', model: 'deepseek-flash', key: 'standin-key', recipient }
    expect((await post('/api/setup/connect', { ...choice, recipient: 'https://elsewhere.example' })).ok).toBe(false)
    expect(standin.requests).toHaveLength(0)
    expect((await post('/api/setup/connect', choice))).toEqual({ ok: true, route: 'deepseek/deepseek-flash' })
    expect(standin.requests).toHaveLength(1)
    expect(standin.requests[0]).toMatchObject({ model: 'deepseek-flash', reasoning_effort: 'max', thinking: { type: 'enabled' } })
    expect(JSON.stringify(standin.requests[0])).not.toContain('standin-key')
    expect((await get('/api/setup')).isFinished).toBe(true)
    expect((await get('/api/setup/notice')).notice).toBeNull()
    await os.shutdown()
    await boot()
    expect((await get('/api/setup/models')).first).toBe(false)
    expect((await stepOf('model')).state).toBe('works')
    expect(standin.requests).toHaveLength(1)
    for (const role of os.router.listRoleRoutes()) {
      expect(role).toMatchObject({ isByHand: true, primaryRoute: 'deepseek/deepseek-flash', fallbackRoute: 'deepseek/deepseek-flash', effort: 'max' })
    }
    const original = os.router.listRoleRoutes()
    expect((await post('/api/setup/connect', { ...choice, key: 'invalid' })).ok).toBe(false)
    expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
    expect(os.router.listRoleRoutes()).toEqual(original)
  })

  it('checks the limit before a real setup trial and debits only the trial actually sent', async () => {
    await boot({ DEEPSEEK_API_KEY: 'keep-this-key' })
    const { providers } = await get('/api/setup/models')
    const { recipient } = providers.find((provider: { id: string }) => provider.id === 'deepseek')
    const choice = { provider: 'deepseek', model: 'deepseek-flash', key: 'standin-key', recipient }
    const before = os.router.listRoleRoutes()
    os.router.setDailyBudget(0.001)
    expect(await post('/api/setup/connect', choice)).toMatchObject({ ok: false, error: expect.stringMatching(/limit/i) })
    expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('keep-this-key')
    expect(os.router.listRoleRoutes()).toEqual(before)
    expect(standin.requests).toHaveLength(0)
    expect(os.router.dailySummary()).toMatchObject({ totalCalls: 0, heldUsd: 0 })
    os.router.setDailyBudget(2)
    expect((await post('/api/setup/connect', choice)).ok).toBe(true)
    expect(standin.requests).toHaveLength(1)
    expect(os.router.dailySummary()).toMatchObject({ totalCalls: 1, heldUsd: 0 })
    expect(os.router.dailySummary().totalCostUsd).toBeGreaterThan(0)
  })

  it('activates a manually named compatible model without probing a directory or lending it an existing key', async () => {
    await boot({ DEEPSEEK_API_KEY: 'secret-that-must-stay' })
    const choice = { provider: 'compatible', address: standin.baseUrl, model: 'deepseek-flash' }
    expect((await post('/api/setup/connect', choice)).ok).toBe(false)
    expect(os.router.listCustomProviders()).toHaveLength(0)
    expect((await post('/api/setup/connect', { ...choice, address: 'http://other.example/v1', key: 'unsafe' })).ok).toBe(false)
    const result = await post('/api/setup/connect', { ...choice, key: 'standin-key' })
    expect(result).toMatchObject({ ok: true, route: expect.stringMatching(/^own-.*\/deepseek-flash$/) })
    expect(standin.requests).toHaveLength(1)
    expect((await os.llm.resolveEndpoint(result.route)).apiKey).toBe('standin-key')
    expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('secret-that-must-stay')
  })

  it.each([
    ['anthropic', startClaude, 'claude-sonnet-5-6', '/v1/messages', '/v1', '/v1/messages', 'x-api-key'],
    ['gemini', startGemini, 'gemini-4-neon', '/v1beta/', '/v1beta', '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse', 'x-goog-api-key'],
  ] as const)('tests and retains the selected custom %s protocol after restart', async (protocol, start, model, input, base, path, header) => {
    await boot()
    const gateway = await start(() => ({ text: 'Ready.' }))
    try {
      const address = gateway.url + '/proxy' + input
      const result = await post('/api/setup/connect', { provider: 'compatible', protocol, address, name: 'Personal API', key: 'local-test-token', model })
      expect(result).toMatchObject({ ok: true })
      expect(gateway.asked).toHaveLength(1)
      expect(gateway.asked[0]).toMatchObject({ path: '/proxy' + path, headers: { [header]: 'local-test-token' } })
      expect(gateway.refusals).toEqual([])
      expect(os.router.listCustomProviders()[0]).toMatchObject({ name: 'Personal API', protocol, baseUrl: gateway.url + '/proxy' + base })
      await os.shutdown()
      await boot()
      expect(await os.llm.resolveEndpoint(result.route)).toMatchObject({ model, protocol, apiKey: 'local-test-token' })
      expect(os.router.resolveRolePlan('coordinator')).toMatchObject({ primaryRoute: result.route, fallbackRoute: result.route })
      expect(gateway.asked).toHaveLength(1)
    } finally { await gateway.close() }
  })

  it('rejects unsupported protocols and insecure custom credentials before any probe in setup and settings', async () => {
    await boot()
    const before = os.router.listRoleRoutes()
    for (const path of ['/api/setup/connect', '/api/models/own']) {
      const choice = { provider: 'compatible', name: 'Gateway', model: 'test', key: 'dummy-key' }
      expect(await post(path, { ...choice, protocol: 'unknown', address: standin.baseUrl })).toMatchObject({ ok: false, error: expect.stringContaining('protocol') })
      expect(await post(path, { ...choice, protocol: 'gemini', address: 'http://gateway.example/v1beta' })).toMatchObject({ ok: false, error: expect.stringContaining('HTTPS') })
      expect(await post(path, { ...choice, model: 'bad?query', address: standin.baseUrl })).toMatchObject({ ok: false, error: expect.stringContaining('ID') })
    }
    expect(os.router.listCustomProviders()).toHaveLength(0)
    expect(os.router.listRoleRoutes()).toEqual(before)
    expect(standin.requests).toHaveLength(0)
  })

  it('rotates the saved key without changing any role or its thinking level', async () => {
    await boot()
    const { providers } = await get('/api/setup/models')
    const recipient = providers.find((provider: { id: string }) => provider.id === 'deepseek').recipient
    const route = 'deepseek/deepseek-flash'
    expect((await post('/api/setup/connect', { provider: 'deepseek', model: 'deepseek-flash', key: 'standin-key', recipient })).ok).toBe(true)
    const before = os.router.listRoleRoutes()
    expect((await post('/api/setup/key', { name: 'DEEPSEEK_API_KEY', value: 'standin-key' })).ok).toBe(true)
    expect(os.router.listRoleRoutes()).toEqual(before)
    expect((await get('/api/nyx')).models.pinned).toEqual({ route, effort: 'max' })
    expect(standin.requests.at(-1)).toMatchObject({ model: 'deepseek-flash', reasoning_effort: 'max' })
    await os.agent.chat({ sessionId: 'pinned-dest', message: 'Hello' })
    const { recent } = await post('/api/conversation/details', { sessionId: 'pinned-dest' })
    expect(recent[0]).toMatchObject({ route, effort: 'max', destinations: [recipient] })
    expect(JSON.stringify(recent)).not.toContain('standin-key')
    os.router.setRoleRoute('researcher', { effort: 'high', isByHand: true })
    const customized = os.router.listRoleRoutes()
    expect((await post('/api/setup/key', { name: 'DEEPSEEK_API_KEY', value: 'standin-key' })).ok).toBe(true)
    expect(os.router.listRoleRoutes()).toEqual(customized)
    expect((await get('/api/nyx')).models.pinned).toEqual({ route, effort: 'custom' })
  })

  it('saves a settings key without selecting a preset, even on a fresh install', async () => {
    await boot()
    const before = os.router.listRoleRoutes()
    const { providers, keyProviders } = await get('/api/setup/models')
    const name = 'DEEPSEEK_API_KEY'
    const { recipient } = providers.find((item: { id: string }) => item.id === keyProviders[name])
    const candidate = { saveOnly: true, name, value: 'standin-key', recipient }
    expect(await post('/api/setup/key', { ...candidate, recipient: 'https://stale.invalid' })).toMatchObject({ ok: false })
    expect(standin.requests).toHaveLength(0)
    expect(await post('/api/setup/key', candidate)).toMatchObject({ ok: true })
    expect(os.router.listRoleRoutes()).toEqual(before)
    expect(os.vault.resolve(name)).toBe('standin-key')
    expect(standin.requests).toHaveLength(1)
  })

  it.each(['address', 'key', 'roles'])('rejects the candidate when another device changes the %s during the test', async (change) => {
    await boot()
    const name = 'DEEPSEEK_API_KEY'
    replies.push({ content: 'Ready.', delayMs: 250 })
    const pending = post('/api/setup/key', { name, value: 'standin-key' })
    await vi.waitFor(() => expect(standin.requests).toHaveLength(1))
    if (change === 'address') os.vault.setSecret('DEEPSEEK_BASE_URL', standin.baseUrl + '/another')
    if (change === 'key') os.vault.setSecret(name, 'newer-key')
    if (change === 'roles') os.router.useOnly('openai/gpt-6-luna', '')
    const after = os.router.listRoleRoutes()
    const answer = await pending
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining('destination changed') })
    expect(JSON.stringify(answer)).not.toMatch(/standin-key|newer-key/)
    expect(os.vault.resolve(name)).toBe(change === 'key' ? 'newer-key' : undefined)
    expect(os.router.listRoleRoutes()).toEqual(after)
    expect(standin.requests).toHaveLength(1)
  })

  it('keeps the previous key on a failed settings probe and redacts a reflected candidate', async () => {
    await boot({ DEEPSEEK_API_KEY: 'previous' })
    const name = 'DEEPSEEK_API_KEY'
    const candidate = { name, value: 'standin-key', saveOnly: true }
    replies.push({ status: 402, errorMessage: 'Insufficient Balance' }, { content: 'Ready, standin-key.' })
    expect(await post('/api/setup/key', candidate)).toMatchObject({ ok: false })
    expect(os.vault.resolve(name)).toBe('previous')
    os.router.useOnly('deepseek/deepseek-flash', 'max')
    const answer = await post('/api/setup/key', candidate)
    expect(answer).toMatchObject({ ok: true })
    expect(JSON.stringify(answer)).not.toContain(candidate.value)
  })

  it('counts a model only after it said something, and never keeps a key that was refused', async () => {
    await boot()
    expect((await get('/api/setup/notice')).notice).toMatchObject({ step: 'model', kind: 'missing' })
    const setup = await get('/api/setup')
    expect(setup.steps.map((step: { id: string }) => step.id)).toEqual(['you', 'model', 'search', 'accounts', 'first', 'telegram', 'phone'])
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
      expect((await get('/api/setup/notice')).notice).toEqual({ step: 'search', kind: 'broken', words: 'Tavily refused the key. Trying Keenable instead.' })
      expect((await get('/api/nyx')).search.find((item: { id: string }) => item.id === 'tavily')).toMatchObject({ trouble: 'Tavily refused the key.' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('remembers what the owner chose, and asks a server from before for nothing', async () => {
    await boot({ DEEPSEEK_API_KEY: 'standin-key', NYX_DOMAIN_IN_APP: 'true', NYX_PUBLIC_URL: 'http://localhost:3080' })
    expect((await get('/api/setup')).you).toMatchObject({ isChosen: false })
    await post('/api/setup/you', { ownerTitle: ' Sam ' })
    expect(os.memory.getPersona().ownerTitle).toBe('Sam')
    // Leaving a field empty changes nothing.
    await post('/api/setup/you', { ownerTitle: '' })
    const setup = await get('/api/setup')
    expect(setup.you).toMatchObject({ ownerTitle: 'Sam', isChosen: true })
    expect(await get('/api/address')).toMatchObject({ canChange: true, domain: '', qr: '' })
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
    const { url, qr } = await get('/api/address')
    expect(url).toBe('https://nyx.example.com')
    expect(qr).toMatch(/^<svg /)
    expect(await stepOf('phone')).toMatchObject({ state: 'works', words: 'Server reachable at nyx.example.com.' })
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
      const { owner } = await waiting
      expect(owner.id).toBe('4242')
      expect(telegram.sent).toHaveLength(0)
      expect(os.vault.has('TELEGRAM_BOT_TOKEN')).toBe(false)
      expect((await post('/api/setup/telegram/resume', { id: bot.id })).link).toBe(bot.link)
      expect((await post('/api/setup/telegram/confirm', { id: bot.id, account: '666' })).ok).toBe(false)
      const { step } = await post('/api/setup/telegram/confirm', { id: bot.id, account: owner.id })
      expect((await post('/api/setup/telegram/confirm', { id: bot.id, account: owner.id })).ok).toBe(false)
      expect(os.channels.listAccess().find(app => app.channel === 'telegram')?.lastExchange?.repliedAt).toBeGreaterThan(0)
      expect(step).toMatchObject({ state: 'works', words: 'Message Nyx at @luna_test_bot. Only your account receives replies.' })
      expect(os.vault.resolve('TELEGRAM_ALLOWED_USER_IDS')).toBe('4242')
      expect(telegram.sent).toEqual([{ chatId: '4242', text: expect.stringContaining('I answer only you') }])
      expect(await stepOf('telegram')).toMatchObject({ state: 'works' })
      expect((await post('/api/setup/telegram/wait', { id: bot.id })).ok).toBe(false)
      expect(JSON.stringify(await get('/api/setup'))).not.toContain(STANDIN_TOKEN)
    } finally {
      await telegram.close()
    }
  })

  it('drops an unused Telegram credential on expiry without waiting for another request, or immediately on cancel', async () => {
    const telegram = await startTelegramStandin()
    try {
      await boot({ TELEGRAM_API_URL: telegram.url })
      const start = os.channels.pairTelegram.bind(os.channels)
      const pairing = await start(STANDIN_TOKEN)
      const released = vi.spyOn(pairing, 'release')
      const pair = vi.spyOn(os.channels, 'pairTelegram').mockImplementationOnce(async () => {
        Object.defineProperty(pairing, 'expiresAt', { value: Date.now() + 50 })
        return pairing
      })
      const expired = await post('/api/setup/telegram', { token: STANDIN_TOKEN })
      await vi.waitFor(() => expect(released).toHaveBeenCalledOnce())
      expect((await post('/api/setup/telegram/resume', { id: expired.id })).ok).toBe(false)
      const cancelled = await post('/api/setup/telegram', { token: STANDIN_TOKEN })
      const second = await pair.mock.results[1]?.value
      await post('/api/setup/telegram/cancel', { id: cancelled.id })
      expect(second?.isOver).toBe(true)
      expect((await post('/api/setup/telegram/confirm', { id: cancelled.id, account: '4242' })).ok).toBe(false)
      expect(os.vault.has('TELEGRAM_BOT_TOKEN')).toBe(false)
      expect(telegram.sent).toHaveLength(0)
    } finally { await telegram.close() }
  })

  it('lets one more account in with the bot that she listens to already', async () => {
    const telegram = await startTelegramStandin()
    try {
      await boot({ TELEGRAM_API_URL: telegram.url, TELEGRAM_BOT_TOKEN: STANDIN_TOKEN, TELEGRAM_ALLOWED_USER_IDS: '4242', NYX_TEST_TELEGRAM: 'on' })
      const bot = await post('/api/setup/telegram')
      const waiting = post('/api/setup/telegram/wait', { id: bot.id })
      telegram.write(77, `/start ${bot.link.split('=')[1]}`)
      expect((await waiting).owner.id).toBe('77')
      expect((await post('/api/setup/telegram/confirm', { id: bot.id, account: '77' })).step).toMatchObject({ state: 'works' })
      expect(os.vault.resolve('TELEGRAM_ALLOWED_USER_IDS')).toBe('4242,77')
    } finally {
      await telegram.close()
    }
  })
})
