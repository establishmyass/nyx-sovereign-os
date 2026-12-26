import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DISCORD_TOKEN, startDiscordStandin } from '../../channels/tests/support/discord-standin.ts'
import { until } from '../../channels/tests/support/socket-standin.ts'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('the chat apps in the whole program', () => {
  let folder: string
  let model: DeepSeekStandin
  let discord: Awaited<ReturnType<typeof startDiscordStandin>>
  let os: NyxOsInstance
  let replies: StandinReply[]
  const headers = { authorization: 'Bearer app-token-0123456789' }
  const post = async (path: string, body: object): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()
  const nyx = async (): Promise<any> => (await fetch(`${os.http.baseUrl}/api/nyx`, { headers })).json()

  async function boot(env: NodeJS.ProcessEnv = {}): Promise<void> {
    os = await createNyxOs({
      homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, authToken: 'app-token-0123456789',
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl, NYX_PUBLIC_URL: 'https://luna.example', ...env },
      enableTelegramPolling: false, enableDiscordGateway: true, watchdogIntervalMs: 0, schedulerIntervalMs: 0,
    })
    await os.listen()
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-chat-apps-'))
    replies = []
    model = await startDeepSeekStandin({ replies: () => replies.shift() ?? { content: 'All good.' } })
    discord = await startDiscordStandin()
    const real = fetch
    vi.stubGlobal('fetch', ((address, init) => new URL(address instanceof Request ? address.url : address).hostname.endsWith('.com') ? discord.fetchFn(address, init) : real(address, init)) as typeof fetch)
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    await os.shutdown()
    await model.close()
    await discord.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('connects Discord from the form, after a real try, and forgets it again', async () => {
    await boot()
    expect(await post('/api/nyx/chat-app', { channel: 'discord', token: 'wrong', accounts: '111' })).toMatchObject({ ok: false, error: expect.stringContaining('Discord doesn\'t know this token') })
    expect(await post('/api/nyx/chat-app', { channel: 'discord', token: DISCORD_TOKEN, accounts: 'sam' })).toMatchObject({ ok: false, error: 'An ID has only digits. Put commas between more than one.' })
    expect(await post('/api/nyx/chat-app', { channel: 'myspace', token: 'x' })).toMatchObject({ ok: false })
    expect(await post('/api/nyx/chat-app', { channel: 'discord', token: DISCORD_TOKEN, accounts: '111' })).toMatchObject({ name: 'luna' })
    const { connections, telegramDecides } = await nyx()
    expect(connections.map((app: { channel: string }) => app.channel).sort()).toEqual(['discord', 'feishu', 'qq', 'slack', 'sms', 'telegram', 'whatsapp'])
    expect(connections.find((app: { channel: string }) => app.channel === 'discord')).toMatchObject({ connected: true, accounts: ['111'] })
    expect(JSON.stringify(connections)).not.toContain(DISCORD_TOKEN)
    expect(telegramDecides).toEqual({ questions: false, drafts: false })
    await post('/api/nyx/chat-app/decides', { questions: true })
    expect((await nyx()).telegramDecides).toEqual({ questions: true, drafts: false })

    discord.write('222', 'hello')
    await until(() => os.channels.listBlockedSenders().length === 1)
    await post('/api/nyx/chat-app/allow', { channel: 'discord', account: '222' })
    discord.write('222', 'hello again')
    await until(() => discord.said.length === 1)
    expect(discord.said).toEqual([{ channel: 'dm-222', text: 'All good.' }])
    await post('/api/nyx/chat-app', { channel: 'discord', remove: true })
    expect(os.vault.has('DISCORD_BOT_TOKEN')).toBe(false)
  })

  it('waits for the owner to come back from X, and says how it ended', async () => {
    await boot()
    expect(await post('/api/nyx/x/way-back', {})).toMatchObject({ address: 'https://luna.example/x-signed-in' })
    expect(await post('/api/nyx/x', { clientId: 'two words' })).toMatchObject({ ok: false })
    const { url, state } = await post('/api/nyx/x', { clientId: 'client-1', clientSecret: 'secret-1' })
    expect(new URL(url).searchParams.get('redirect_uri')).toBe('https://luna.example/x-signed-in')
    const waiting = post('/api/nyx/x/wait', { state })
    // The browser that comes back may not be signed in to her. A word that nobody was given changes nothing.
    expect((await fetch(`${os.http.baseUrl}/x-signed-in?state=made-up&code=1`)).status).toBe(400)
    expect((await fetch(`${os.http.baseUrl}/x-signed-in?state=${state}&error=access_denied`)).status).toBe(400)
    expect(await waiting).toMatchObject({ ok: false, error: 'You said no there, so nothing is connected.' })
    expect((await nyx()).x).toBe('')
    expect((await fetch(`${os.http.baseUrl}/api/nyx/x`, { method: 'POST', body: '{}' })).status).toBe(401)
  })

  it('says on Discord that a step waits, and answers there after the yes in the app', async () => {
    await boot({ DISCORD_BOT_TOKEN: DISCORD_TOKEN, DISCORD_ALLOWED_USER_IDS: '111' })
    await until(() => discord.signIns.length === 1)
    replies = [{ toolCalls: [{ name: 'bash_exec', arguments: { command: 'touch private-name.txt' } }] }, { content: 'The file is there.' }]
    discord.write('111', 'please make a file')
    await until(() => discord.said.length === 1)
    expect(discord.said[0]?.text).toMatch(/^I need your yes before I go on\. [\s\S]*\nDecide it in the app: https:\/\/luna\.example\/activity$/)
    expect(discord.said[0]?.text).not.toContain('private-name')
    // Nothing that anybody writes there decides it.
    const [question] = os.sentinel.pendingApprovals()
    os.sentinel.decidePending(question?.code ?? '', 'approve', 'web')
    await until(() => discord.said.length === 2)
    expect(discord.said[1]).toEqual({ channel: 'dm-111', text: 'The file is there.' })
  })

  it('takes Discord\'s late answer back to Discord after a restart', async () => {
    const env = { DISCORD_BOT_TOKEN: DISCORD_TOKEN, DISCORD_ALLOWED_USER_IDS: '111' }
    await boot(env)
    await until(() => discord.signIns.length === 1)
    replies = [{ toolCalls: [{ name: 'bash_exec', arguments: { command: 'touch a.txt' } }] }]
    discord.write('111', 'please make a file')
    await until(() => os.sentinel.pendingApprovals().length === 1)
    await os.shutdown()
    // It goes on after the start, so nothing failed.
    expect(discord.said.filter(({ text }) => text.startsWith('Sorry'))).toEqual([])
    replies = [{ content: 'It is done now.' }]
    await boot(env)
    await until(() => os.sentinel.pendingApprovals().length === 1)
    os.sentinel.decidePending(os.sentinel.pendingApprovals()[0]?.code ?? '', 'approve', 'web')
    await until(() => discord.said.some(({ text }) => text === 'It is done now.'))
    expect(discord.said.at(-1)?.channel).toBe('dm-111')
  })
})
