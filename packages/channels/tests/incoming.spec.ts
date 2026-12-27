/** A message from a chat app comes only once. So a restart in the wrong moment must not lose it, and nothing may answer it twice. */
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CredentialsVault, NyxHttpServer, NyxKernel, SettingsStore } from '@nyx-os/kernel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxChannelsService, type HeardMessage, type NyxChannelsOptions } from '../src/index.ts'
import { STANDIN_TOKEN, startTelegramStandin, type TelegramStandin } from './support/telegram-standin.ts'

type Answer = (text: string) => Promise<string> | string
const SHUTS_DOWN = new Error('Nyx is shutting down.')

describe('a message between its arrival and her', () => {
  let folder: string
  let kernel: NyxKernel
  let http: NyxHttpServer
  let channels: NyxChannelsService
  let telegram: TelegramStandin
  /** What came to her, in its order. */
  let heard: string[]
  /** What went out through WhatsApp. */
  let sent: string[]
  /** How long WhatsApp takes for a file. */
  let file: () => Promise<Response>
  let sending: () => Promise<void>

  const fetchFn = (async (address: string | URL | Request, init?: RequestInit) => {
    const url = String(address)
    if (url.startsWith(telegram.url)) return fetch(url, init)
    if (url.endsWith('/messages')) { await sending(); sent.push((JSON.parse(String(init?.body)) as { text: { body: string } }).text.body); return Response.json({}) }
    return url.includes('fbsbx') ? file() : Response.json({ url: 'https://lookaside.fbsbx.com/x' })
  }) as typeof fetch

  async function boot(answer: Answer, options: NyxChannelsOptions = {}): Promise<void> {
    kernel = new NyxKernel()
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0 })
    const env = { WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_APP_SECRET: 's', WHATSAPP_ALLOWED_PHONES: '15550100199', TELEGRAM_API_URL: telegram.url, TELEGRAM_BOT_TOKEN: STANDIN_TOKEN, TELEGRAM_ALLOWED_USER_IDS: '7' }
    for (const [name, part] of Object.entries({ vault: new CredentialsVault({ homeDir: folder, env }), settings: new SettingsStore(join(folder, 'settings.json')), http })) kernel.provide(name, part)
    channels = await kernel.mount(new NyxChannelsService({ dbPath: join(folder, 'channels.sqlite'), opensLater: true, fetchFn, ...options }))
    const hear = async (text: string): Promise<string> => { heard.push(text); return answer(text) }
    channels.setChatHook(({ text, media }: HeardMessage) => hear(media.length === 0 ? text : `${text} with a file`))
    channels.setTelegramHooks({ onMessage: ({ text }) => hear(text) })
    await http.listen()
    channels.open()
  }
  async function stop(): Promise<void> { await http.close(); await kernel.shutdown() }
  async function whatsapp(...messages: { id: string, text?: string, picture?: true }[]): Promise<void> {
    const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: messages.map(({ id, text, picture }) => ({ from: '15550100199', id, ...(picture ? { type: 'image', image: { id: 'p', mime_type: 'image/png', caption: text } } : { type: 'text', text: { body: text } }) })) } }] }] })
    const res = await fetch(`${http.baseUrl}/webhooks/whatsapp`, { method: 'POST', body: raw, headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', 's').update(raw).digest('hex')}` } })
    expect(res.status).toBe(200)
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-incoming-'))
    telegram = await startTelegramStandin()
    heard = []
    sent = []
    file = async () => new Response('a picture')
    sending = async () => undefined
  })
  afterEach(async () => { await stop(); await telegram.close(); rmSync(folder, { recursive: true, force: true }) })

  it('comes to her at once, also beside others in one delivery, and in its order', async () => {
    let giveFile = (): void => undefined
    let answerFirst = (): void => undefined
    file = () => new Promise((resolve) => { giveFile = () => { resolve(new Response('a picture')) } })
    // She is at work on the first for long. The others don't wait for that.
    await boot(text => text.startsWith('look') ? new Promise((resolve) => { answerFirst = () => { resolve('A cat.') } }) : `I heard: ${text}`)
    await whatsapp({ id: 'a', text: 'look', picture: true }, { id: 'b', text: 'what is it?' }, { id: 'c', text: 'and where?' })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(heard).toEqual([])
    giveFile()
    await expect.poll(() => heard).toEqual(['look with a file', 'what is it?', 'and where?'])
    await expect.poll(() => sent).toEqual(['I heard: what is it?', 'I heard: and where?'])
    answerFirst()
  })

  it('is taken up after a restart when she hadn\'t got it, and then once', async () => {
    let giveUp = (): void => undefined
    file = () => new Promise((_resolve, reject) => { giveUp = () => { reject(new Error('Gone.')) } })
    await boot(() => 'Seen.')
    await whatsapp({ id: 'a', text: 'look', picture: true })
    // Without a word before, like a power cut: the old service is just gone.
    const old = kernel
    await http.close()
    await boot(() => 'Seen.')
    await expect.poll(() => sent).toEqual(['Seen.'])
    expect(heard).toEqual(['look\n[1 of the files in this message couldn\'t be fetched.]'])
    await whatsapp({ id: 'a', text: 'look' })
    await stop()
    await boot(() => 'Seen.')
    await channels.whenIdle()
    expect(heard).toHaveLength(1)
    const stopped = old.shutdown()
    giveUp()
    await stopped
  })

  it('stays for the next start when she shuts down, and an answer that stands still goes out', async () => {
    let letGo = (): void => undefined
    const shutsDown = new Promise<string>((_resolve, reject) => { letGo = () => { reject(SHUTS_DOWN) } })
    sending = () => new Promise(resolve => setTimeout(resolve, 200))
    await boot(text => text === 'later' ? shutsDown : 'Now.')
    await whatsapp({ id: 'a', text: 'later' }, { id: 'b', text: 'now' })
    await expect.poll(() => heard).toEqual(['later', 'now'])
    letGo()
    await stop()
    expect(sent).toEqual(['Now.'])
    await boot(() => 'Later.')
    await expect.poll(() => sent).toEqual(['Now.', 'Later.'])
    expect(heard).toEqual(['later', 'now', 'later'])
  })

  it('waits at Telegram until somebody is there who answers, and is answered once when Telegram brings it again', async () => {
    telegram.write(7, 'hello')
    await boot(() => 'Hi.', { enableTelegramPolling: false })
    expect(heard).toEqual([])
    const update = { update_id: 1, message: { message_id: 1, chat: { id: 7 }, from: { id: 7 }, text: 'hello' } }
    await channels.telegram?.handleUpdate(update)
    await stop()
    // The power went before Telegram heard that she has it.
    await boot(() => 'Hi.')
    telegram.write(7, 'more')
    await expect.poll(() => heard).toEqual(['hello', 'more'])
  })

  it('takes half an answer back that a power cut left in Telegram', async () => {
    await boot(() => '')
    channels.setTelegramHooks({ onMessage: async ({ onProgressDelta }) => { await onProgressDelta?.('The answer is'); return new Promise(() => undefined) } })
    telegram.write(7, 'explain')
    await expect.poll(() => telegram.sent.length).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 20))
    // The old service is just gone, and doesn't get to say anything.
    const old = kernel
    await http.close()
    await boot(() => 'The answer is 42.')
    await expect.poll(() => telegram.sent.at(-1)?.text).toBe('The answer is 42.')
    expect(telegram.removed).toEqual([1])
    await old.shutdown()
  })

  it('leaves no half answer in Telegram when she shuts down, and takes the message up again', async () => {
    await boot(() => '')
    let letGo = (): void => undefined
    channels.setTelegramHooks({ onMessage: async ({ onProgressDelta }) => { await onProgressDelta?.('The answer is'); await new Promise<void>((resolve) => { letGo = resolve }); throw SHUTS_DOWN } })
    telegram.write(7, 'explain')
    await expect.poll(() => telegram.sent.length).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 20))
    letGo()
    await stop()
    expect(telegram.removed).toEqual([1])
    await boot(() => 'The answer is 42.')
    await expect.poll(() => telegram.sent.at(-1)?.text).toBe('The answer is 42.')
    expect(heard).toEqual(['explain'])
  })
})
