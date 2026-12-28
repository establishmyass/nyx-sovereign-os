import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CredentialsVault } from '@nyx-os/kernel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { STANDIN_TOKEN, startTelegramStandin } from '../../channels/tests/support/telegram-standin.ts'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('the first screen, and what the owner brings along', () => {
  let folder: string
  let standin: DeepSeekStandin
  let os: NyxOsInstance
  let answers: StandinReply[]

  const headers = { authorization: 'Bearer app-token-0123456789' }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()
  const talk = async (sessionId: string, text: string): Promise<void> => {
    const { runId } = await post('/api/messages', { sessionId, text })
    for (let i = 0; i < 400; i += 1) {
      const run = (await get(`/api/runs?sessionId=${sessionId}`)).runs.find((item: any) => item.id === runId)
      if (run?.status === 'done') return
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error('No end.')
  }

  beforeEach(async () => {
    answers = [{ content: 'Okay, **done**.' }]
    folder = mkdtempSync(join(tmpdir(), 'nyx-first-screen-'))
    standin = await startDeepSeekStandin({ replies: () => answers.length > 1 ? answers.shift()! : answers[0]! })
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, authToken: 'app-token-0123456789', env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    await os.listen()
  })
  afterEach(async () => {
    await os.shutdown()
    await standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('shows the chats with their last words, the helpers with a face, and what waits', async () => {
    expect(await get('/api/home')).toEqual({ ok: true, chats: [], helpers: [], now: [], waiting: 0 })
    const { id } = await post('/api/crew/helper', { name: 'Coach', job: 'Help me run more.', reach: 'web', budget: '0' })
    await talk('app-1', 'Buy flowers')
    await talk(`app-with-${id}--abc`, 'Shall I run today?')
    // Her own jobs, and rooms with other people, don't stand among the chats.
    await talk('job:plan-1', 'A job')
    const { chats, helpers, waiting } = await get('/api/home')
    expect(chats.map((chat: any) => [chat.id, chat.words, chat.isMine, chat.isBusy, chat.helper])).toEqual([
      [`app-with-${id}--abc`, 'Okay, **done**.', false, false, id],
      ['app-1', 'Okay, **done**.', false, false, ''],
    ])
    expect(helpers).toMatchObject([{ id, name: 'Coach', job: 'Help me run more.' }])
    expect(waiting).toBe(0)
    expect((await fetch(`${os.http.baseUrl}/api/home`)).status).toBe(401)
  })

  it('keeps infrequent bots and older private results visible without leaking jobs or rooms', async () => {
    const { id } = await post('/api/crew/helper', { name: 'Coach', job: 'Run.', reach: 'web', budget: '0' })
    const current = `app-with-${id}--main`
    const former = `app-with-${id}--old`
    await talk('app-main', 'Home')
    await talk(current, 'Coach')
    await talk(former, 'Practice the pentathlon')
    expect(os.agent.renameSession(former, 'Vintage advice')).toBe(true)
    // A shared audience is protected even without the conventional room prefix.
    await os.agent.chat({ sessionId: 'other-participants', audience: 'shared', message: 'Vintage pentathlon' })
    for (const key of ['job:hidden', 'a2a:hidden', 'room:tg:hidden', 'app-x:sub:hidden']) os.agent.openChat(key, 'Vintage advice')
    for (let i = 0; i < 220; i++) os.agent.openChat(`recent-${i}`, 'Recent')
    const { chats, hasOlder } = await get('/api/home')
    expect(hasOlder).toBe(true)
    expect(chats).toHaveLength(82)
    expect(chats).toContainEqual(expect.objectContaining({ id: current, helper: id, words: 'Okay, **done**.' }))
    expect(chats).toContainEqual(expect.objectContaining({ id: 'app-main' }))
    expect(chats).not.toContainEqual(expect.objectContaining({ id: former }))
    const history = '/api/home/history'
    expect((await post(history, { bot: id })).chats.map((chat: any) => chat.id)).toEqual([former])
    expect((await post(history, { bot: '', offset: 160 })).chats).toHaveLength(60)
    expect((await post(history, { query: 'pentathlon' })).chats).toMatchObject([{ id: former, words: expect.stringContaining('pentathlon') }])
    expect((await post(history, { query: 'vintage' })).chats).toMatchObject([{ id: former }])
    expect((await post(history, { id: former })).chats).toMatchObject([{ title: 'Vintage advice' }])
    expect((await post(history, { id: 'job:hidden' })).chats).toEqual([])
    expect((await post(history, { id: 'other-participants' })).chats).toEqual([])
    expect((await fetch(`${os.http.baseUrl}${history}`, { method: 'POST', body: '{}' })).status).toBe(401)
  })

  it('says under Activity what came out, and leaves plain answers in the chat', async () => {
    answers = [{ content: 'Paris.' }]
    await talk('app-1', 'What is the capital of France?')
    expect((await get('/api/activity')).runs).toEqual([])
    answers = [{ toolCalls: [{ name: 'fs_list', arguments: { path: '.' } }] }, { content: 'The folder is **empty**.\n\nShall I fill it?' }]
    await talk('app-1', 'Look into the folder')
    expect((await get('/api/activity')).runs).toMatchObject([{ title: 'Look into the folder', toolCalls: 1, outcome: 'The folder is **empty**.\n\nShall I fill it?' }])
  })

  it('gives a helper the face that the owner chose, and one of its own before', async () => {
    const { id } = await post('/api/crew/helper', { name: 'Coach', job: 'Run.', reach: 'web', budget: '0' })
    const look = async (): Promise<any> => (await get('/api/crew')).helpers[0].look
    const first = await look()
    expect(await look()).toEqual(first)
    await post('/api/crew/helper', { id, name: 'Coach', job: 'Run.', reach: 'web', budget: '0', look: { shape: first.shape, color: '#6fcf97' } })
    expect((await look()).shape).toBe(first.shape)
    // A change that says nothing about the face keeps it.
    const chosen = await look()
    await post('/api/crew/helper', { id, name: 'Coach', job: 'Walk.', reach: 'web', budget: '0' })
    expect(await look()).toEqual(chosen)
  })

  it('keeps the memories that the owner looked at, each one once', async () => {
    expect((await post('/api/memories/import', { lines: [] })).ok).toBe(false)
    expect((await post('/api/memories/import', { lines: Array.from({ length: 301 }, (_, i) => `Thing ${i}`) })).ok).toBe(false)
    expect((await post('/api/memories/import', { lines: ['I live in Austin.', ' I live in Austin. ', '', 'My sister is Lan.'] })).count).toBe(2)
    expect((await post('/api/memories/import', { lines: ['i live in austin.', 'I like tea.'] })).count).toBe(1)
    await talk('app-1', 'Where do I live, in Austin?')
    expect(JSON.stringify(standin.requests.at(-1))).toContain('I live in Austin.')
  })

  it('reads a document into her memory', async () => {
    const dataBase64 = Buffer.from('The boiler was last checked in May.').toString('base64')
    expect(await post('/api/memories/document', { filename: 'house.txt', mimeType: 'text/plain', dataBase64 })).toMatchObject({ ok: true, chunksStored: 1 })
    expect((await post('/api/memories/document', { filename: 'empty.txt', dataBase64: Buffer.from('  ').toString('base64') })).ok).toBe(false)
  })

  it('connects a chat app only with a token and the accounts that may write', async () => {
    const vault = os.kernel.require<CredentialsVault>('vault')
    const telegram = await startTelegramStandin()
    vault.setSecret('TELEGRAM_API_URL', telegram.url)
    const token = STANDIN_TOKEN
    for (const body of [
      { channel: 'telegram', token, accounts: '' },
      { channel: 'telegram', token, accounts: 'everyone' },
      { channel: 'telegram', token: 'no token', accounts: '12345' },
      { channel: 'telegram', token: `123456:${'a'.repeat(35)}`, accounts: '12345' },
      { channel: 'telegram', token: '', accounts: '12345' },
      { channel: 'slack', token, accounts: '12345' },
      { channel: 'constructor', token, accounts: '12345' },
    ]) expect((await post('/api/nyx/chat-app', body)).ok, JSON.stringify(body)).toBe(false)
    expect(vault.has('TELEGRAM_BOT_TOKEN')).toBe(false)

    expect(await post('/api/nyx/chat-app', { channel: 'telegram', token, accounts: '12345, 67890' })).toMatchObject({ ok: true, name: '@luna_test_bot' })
    expect(vault.resolve('TELEGRAM_ALLOWED_USER_IDS')).toBe('12345,67890')
    // No page of the app ever gets the token back.
    expect(JSON.stringify(await get('/api/nyx'))).not.toContain(token)
    expect(await post('/api/nyx/chat-app', { channel: 'telegram', token: '', accounts: '12345' })).toMatchObject({ ok: true })
    expect(vault.resolve('TELEGRAM_BOT_TOKEN')).toBe(token)
    await post('/api/nyx/chat-app', { channel: 'telegram', remove: true })
    expect(vault.has('TELEGRAM_BOT_TOKEN')).toBe(false)
    await telegram.close()
  })
})
