import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { STANDIN_TOKEN, startTelegramStandin, type TelegramStandin } from '../../channels/tests/support/telegram-standin.ts'
import { startDeepSeekStandin, type DeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('what waits for somebody to fill it, and what is the owner\'s own', () => {
  let homeDir: string
  let model: DeepSeekStandin
  let telegram: TelegramStandin
  let os: NyxOsInstance
  const headers = { authorization: 'Bearer app-token-0123456789' }
  const boot = async (env: Record<string, string> = {}, enableTelegramPolling = false): Promise<void> => {
    os = await createNyxOs({ homeDir, workspaceRoot: homeDir, port: 0, authToken: 'app-token-0123456789', enableTelegramPolling, watchdogIntervalMs: 0, schedulerIntervalMs: 0, env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl, ...env } })
    await os.listen()
  }

  beforeEach(async () => {
    homeDir = mkdtempSync(join(tmpdir(), 'nyx-slots-'))
    model = await startDeepSeekStandin({ replies: () => ({ content: 'Yes.' }) })
    telegram = await startTelegramStandin()
  })
  afterEach(async () => {
    await os.shutdown()
    await model.close()
    await telegram.close()
    rmSync(homeDir, { recursive: true, force: true })
  })

  it('shows nothing of payments while nobody can pay, and gives her no computer that nobody connected', async () => {
    await boot()
    expect(os.tools.listAll().map(({ name }) => name).filter(name => /payment/.test(name))).toEqual([])
    expect(os.abilities.list().map(({ id }) => id).filter(id => /payment/.test(id))).toEqual([])
    expect(os.abilities.isOn('computer-use')).toBe(false)
    await os.agent.chat({ sessionId: 'talk', message: 'Can you pay for something, or use the apps on my computer?' })
    expect(JSON.stringify(model.requests)).not.toMatch(/"name":"(?:payment|computer)"/)
    expect(existsSync(join(homeDir, 'state', 'payments.sqlite'))).toBe(false)
    expect(await os.tools.invoke('payment', { op: 'list' }, { sessionId: 'talk', actor: 'nyx' })).toMatchObject({ ok: false })
  })

  it('gives a voice from Telegram to nobody but the owner\'s own program, also when that doesn\'t hear it', async () => {
    await boot({ TELEGRAM_API_URL: telegram.url, TELEGRAM_BOT_TOKEN: STANDIN_TOKEN, TELEGRAM_ALLOWED_USER_IDS: '4242', SOVEREIGN_PC_STT_URL: 'tcp://127.0.0.1:1' }, true)
    const given: { message: string, attachments?: readonly object[] }[] = []
    const chat = os.agent.chat.bind(os.agent)
    os.agent.chat = (input) => { given.push(input as (typeof given)[number]); return chat(input) }
    const sound = Buffer.from('OggS and what only the owner said')
    telegram.speak(4242, sound)
    await expect.poll(() => given.length, { timeout: 5000 }).toBe(1)
    expect(given[0]?.attachments ?? []).toEqual([])
    expect(given[0]?.message).toContain('[A voice message that couldn\'t be turned into words. Your own voice program hears only plain sound (WAV)')
    await expect.poll(() => telegram.sent.some(({ text }) => text.includes('Yes.')), { timeout: 5000 }).toBe(true)
    expect(JSON.stringify(model.requests)).not.toContain(sound.toString('base64'))
    // The app must not let the browser hear it instead.
    expect((await (await fetch(`${os.http.baseUrl}/api/nyx`, { headers })).json() as { voice: { canListen: boolean } }).voice.canListen).toBe(true)
  })
})
