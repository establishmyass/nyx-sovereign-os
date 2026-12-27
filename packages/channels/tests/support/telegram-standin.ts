/** A small stand-in for Telegram's server with one bot, for tests without the internet. */

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export const STANDIN_TOKEN = '123456:AAE-a-token-from-the-standin-0001'

export interface TelegramStandin {
  readonly url: string
  /** What the bot sent or changed, oldest first. */
  readonly sent: { readonly chatId: string, readonly text: string }[]
  /** The messages that it took back, by their ids. */
  readonly removed: number[]
  /** While true, nothing that the bot sends arrives, and it hears nothing back. */
  isDeaf: boolean
  /** So long it takes until it has taken a message back. */
  slowMs: number
  /** Somebody writes to the bot. */
  readonly write: (from: number, text: string, chat?: number) => void
  /** Somebody speaks to it. */
  readonly speak: (from: number, sound: Buffer) => void
  readonly close: () => Promise<void>
}

export async function startTelegramStandin({ port = 0, host = '127.0.0.1' }: { port?: number, host?: string } = {}): Promise<TelegramStandin> {
  const updates: { update_id: number, message: object }[] = []
  const sent: { chatId: string, text: string }[] = []
  const removed: number[] = []
  const wakes = new Set<() => void>()
  let nextId = 1
  let sound = Buffer.alloc(0)
  const server = createServer((request, response) => {
    const [, token = '', method = ''] = /^\/bot([^/]+)\/(\w+)$/.exec(request.url ?? '') ?? []
    let body = ''
    request.on('data', (part) => { body += String(part) })
    request.on('end', () => {
      const answer = (status: number, value: object): void => { response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)) }
      if (request.url === `/file/bot${STANDIN_TOKEN}/voice.oga`) { response.end(sound); return }
      if (token !== STANDIN_TOKEN) { answer(401, { ok: false, error_code: 401, description: 'Unauthorized' }); return }
      const input = JSON.parse(body || '{}') as { offset?: number, timeout?: number, chat_id?: unknown, text?: string, message_id?: number }
      if (method === 'getMe') { answer(200, { ok: true, result: { id: 123_456, is_bot: true, username: 'luna_test_bot' } }); return }
      if (method === 'getFile') { answer(200, { ok: true, result: { file_path: 'voice.oga' } }); return }
      if (method === 'getUpdates') {
        const offset = input.offset ?? 0
        while (updates[0] !== undefined && updates[0].update_id < offset) updates.shift()
        const give = (): void => { clearTimeout(timer); wakes.delete(give); answer(200, { ok: true, result: updates.filter(item => item.update_id >= offset) }) }
        const timer = setTimeout(give, (input.timeout ?? 0) * 1000)
        if (updates.length > 0) give()
        else { wakes.add(give); request.on('close', () => { if (response.destroyed) { clearTimeout(timer); wakes.delete(give) } }) }
        return
      }
      if (standin.isDeaf) return
      if (method === 'deleteMessage') { removed.push(input.message_id ?? 0); setTimeout(() => { answer(200, { ok: true, result: true }) }, standin.slowMs); return }
      if (method === 'sendMessage' || method === 'editMessageText') sent.push({ chatId: String(input.chat_id), text: input.text ?? '' })
      answer(200, { ok: true, result: { message_id: sent.length } })
    })
  })
  await new Promise<void>((resolve) => { server.listen(port, host, resolve) })
  const standin: TelegramStandin = {
    isDeaf: false,
    slowMs: 0,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sent,
    removed,
    write(from, text, chat = from) {
      updates.push({ update_id: nextId++, message: { message_id: nextId, chat: { id: chat }, from: { id: from, first_name: 'Sam' }, text } })
      for (const wake of wakes) wake()
    },
    speak(from, said) {
      sound = Buffer.from(said)
      updates.push({ update_id: nextId++, message: { message_id: nextId, chat: { id: from }, from: { id: from, first_name: 'Sam' }, voice: { file_id: 'v', mime_type: 'audio/ogg' } } })
      for (const wake of wakes) wake()
    },
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections() }),
  }
  return standin
}
