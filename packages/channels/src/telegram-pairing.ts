/**
 * A private Start message identifies one candidate. The signed-in owner still has to confirm that numeric account
 * before it receives a greeting or may give instructions.
 * @module @nyx-os/channels/telegram-pairing
 */

import { randomBytes } from 'node:crypto'

const API = 'https://api.telegram.org'
/** How long the link counts. */
const PAIRING_MS = 15 * 60_000

export interface TelegramPairingOptions {
  readonly token: string
  readonly apiBaseUrl?: string | undefined
  readonly fetchFn?: typeof fetch | undefined
}

export interface TelegramOwner {
  readonly id: string
  readonly name: string
}

/** What the owner has to know when Telegram says no. */
export class TelegramProblem extends Error {}

export const looksLikeTelegramToken = (token: string): boolean => /^\d+:[\w-]{20,}$/.test(token)

interface PairingMessage {
  readonly chat: { readonly id: number }
  readonly from?: { readonly id: number, readonly first_name?: string, readonly username?: string }
  readonly text?: string
}
interface Update {
  readonly update_id: number
  readonly message?: PairingMessage
}

export class TelegramPairing {
  /** The name of the bot, without the @. */
  readonly bot: string
  /** Opens the bot with the secret word. */
  readonly link: string
  private options: TelegramPairingOptions | undefined
  private readonly stopped = new AbortController()
  private readonly word: string
  readonly expiresAt = Date.now() + PAIRING_MS
  private offset = 0
  private owner: TelegramOwner | undefined
  private wake: (() => void) | undefined
  /** She answers with this bot already, so her own ear hears the word. Two readers of one bot get in each other's way. */
  isHeardElsewhere = false

  private constructor(options: TelegramPairingOptions, bot: string) {
    this.options = options
    this.bot = bot
    this.word = randomBytes(18).toString('base64url')
    this.link = `https://t.me/${bot}?start=${this.word}`
  }

  /** Ask Telegram whose token this is. */
  static async start(options: TelegramPairingOptions): Promise<TelegramPairing> {
    if (!looksLikeTelegramToken(options.token)) throw new TelegramProblem('That is not a token from @BotFather. It looks like 123456:ABC and is longer.')
    const me = await callTelegram<{ username?: string }>(options, 'getMe', {})
    if (me.username === undefined) throw new TelegramProblem('Telegram doesn\'t say which bot this is. Try again.')
    return new TelegramPairing(options, me.username)
  }

  get isOver(): boolean { return this.options === undefined || Date.now() >= this.expiresAt }

  /** A bridge may still hold this listener. Drop its credentials and wake an outstanding long poll immediately. */
  release(): void {
    this.options = undefined
    this.owner = undefined
    this.stopped.abort()
    this.wake?.()
    this.wake = undefined
  }

  /** Wait a while for the owner to press Start. Nothing means: not yet. */
  async wait(seconds: number): Promise<TelegramOwner | undefined> {
    if (this.isOver || !this.options) throw new TelegramProblem('This took too long, so the link no longer counts. Start again.')
    if (this.owner !== undefined) return this.owner
    if (this.isHeardElsewhere) {
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, seconds * 1000); this.wake = () => { clearTimeout(timer); resolve() } })
      return this.owner
    }
    const updates = await callTelegram<Update[]>(this.options, 'getUpdates', { offset: this.offset, timeout: seconds, allowed_updates: ['message'] }, seconds + 15, this.stopped.signal)
    for (const { update_id: id, message } of updates) {
      this.offset = Math.max(this.offset, id + 1)
      if (message !== undefined) this.hear(message)
    }
    // Telegram forgets what was read only when the next one is asked for.
    if (this.owner !== undefined && !this.isOver) await callTelegram(this.options, 'getUpdates', { offset: this.offset, timeout: 0 }, 20, this.stopped.signal)
    return this.owner
  }

  /** Whether this message brought the secret word. Only the first matching private account can be confirmed. */
  hear({ chat, from, text }: PairingMessage): boolean {
    // In a group anyone could read it, so only the private chat with the bot counts.
    if (!from || !Number.isSafeInteger(from.id) || from.id <= 0 || chat.id !== from.id || text?.trim() !== `/start ${this.word}` || this.isOver) return false
    this.owner ??= { id: String(from.id), name: from.first_name ?? from.username ?? '' }
    this.wake?.()
    return true
  }

  /** The first message to the owner shows that the way back works too. */
  async greet(owner: TelegramOwner, words: string): Promise<void> {
    if (!this.options || owner.id !== this.owner?.id) throw new TelegramProblem('Check the Telegram account again.')
    await callTelegram(this.options, 'sendMessage', { chat_id: owner.id, text: words }, 20, this.stopped.signal)
  }
}

async function callTelegram<T>({ token, apiBaseUrl, fetchFn = fetch }: TelegramPairingOptions, method: string, body: object, seconds = 20, stop?: AbortSignal): Promise<T> {
  let answer: { ok?: boolean, result?: unknown, error_code?: number, description?: string }
  try {
    const response = await fetchFn(`${(apiBaseUrl ?? API).replace(/\/+$/, '')}/bot${token}/${method}`, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(seconds * 1000), ...(stop ? [stop] : [])]),
    })
    answer = await response.json() as typeof answer
  } catch {
    // The error itself may hold the address, and the token is a part of it.
    throw new TelegramProblem('Your server can\'t reach Telegram right now. Try again in a few minutes.')
  }
  if (answer.ok === true) return answer.result as T
  if (answer.error_code === 401 || answer.error_code === 404) throw new TelegramProblem('Telegram doesn\'t know this token. Copy it again from @BotFather.')
  if (answer.error_code === 409) throw new TelegramProblem('Another program uses this bot already. Make a new one with @BotFather, only for her.')
  throw new TelegramProblem(`Telegram said no: ${(answer.description ?? 'without a reason').slice(0, 160)}`)
}
