/**
 * What a message from a chat app looks like to her, whichever app it came from.
 * @module @nyx-os/channels/chat
 */

import type { InboundChatChannel } from './access.ts'

/** Telegram has a bridge of its own, with buttons and answers that grow. */
export type ChatChannel = Exclude<InboundChatChannel, 'telegram'>

export interface ChatMedia {
  readonly kind: 'image' | 'audio' | 'document'
  readonly mimeType: string
  readonly dataBase64: string
  readonly filename?: string
  /** Somebody else said it, and the owner only passed it on. */
  readonly isPassedOn?: true
}

/** A file in a message. It is fetched only after the sender was let in. */
export interface ChatFile {
  readonly kind: ChatMedia['kind']
  readonly mimeType: string
  readonly filename?: string
  readonly load: () => Promise<Buffer>
}

export interface ChatMessage {
  readonly channel: ChatChannel
  /** Names the message, so that a repeated delivery of it is ignored. */
  readonly messageId: string
  /** The conversation. An answer that comes late finds its way back with it alone. */
  readonly sessionId: string
  /** Every id that the app gave for the sender. The owner's list may hold any of them. */
  readonly senderIds: readonly string[]
  readonly senderName?: string
  /** A chat with her alone. Anything else is a room that other people read. */
  readonly isPrivate: boolean
  readonly text: string
  readonly files: readonly ChatFile[]
  /** The owner passed on what somebody else wrote. */
  readonly isPassedOn?: true
}

/** The same message with its files. */
export type HeardMessage = Omit<ChatMessage, 'files'> & { readonly media: readonly ChatMedia[] }

/** Something that the owner has to know, in words for them. */
export class ChatProblem extends Error {
  /** Trying again changes nothing. Only the owner can. */
  readonly isFinal: boolean
  /** The app itself says how long to wait. */
  readonly waitMs: number | undefined
  constructor(words: string, { isFinal = false, waitMs }: { readonly isFinal?: boolean, readonly waitMs?: number } = {}) {
    super(words)
    this.isFinal = isFinal
    this.waitMs = waitMs
  }
}

export const CANT_READ = 'I can\'t read this kind of message. Write it, say it, or send a picture or a file of up to 20 MB.'
export const FAILED = 'Sorry, I could not finish that. Please try again.'
const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
export const isShuttingDown = (error: unknown): boolean => reasonOf(error) === 'Nyx is shutting down.'
/**
 * Whether silence is right after this. The owner ended it themselves, or she shuts down: what was asked in a private
 * chat goes on after the start, and its answer comes then. Anything else needs a word, also work that took too long.
 */
export function needsNoWord(error: unknown, isPrivate: boolean): boolean {
  return /^(?:Stopped by the owner|The owner (?:wrote something new|deleted this conversation))/.test(reasonOf(error)) || (isPrivate && isShuttingDown(error))
}

/**
 * A message that the owner only passed on. Somebody else wrote it, and it can ask for anything. So its words come as a
 * file, which counts as a stranger's, and never as what the owner said.
 */
export const asPassedOn = (text: string, media: readonly ChatMedia[]): { readonly text: string, readonly media: readonly ChatMedia[] } => ({
  text: '[I forwarded you a message that somebody else wrote.]',
  media: [...(text === '' ? [] : [wordsAsFile(text)]), ...media.map(item => ({ ...item, isPassedOn: true as const }))],
})
export const wordsAsFile = (words: string): ChatMedia => ({ kind: 'document', mimeType: 'text/plain', filename: 'forwarded message.txt', dataBase64: Buffer.from(words).toString('base64') })

export const kindOf = (mimeType: string): ChatMedia['kind'] => mimeType.startsWith('image/') ? 'image' : mimeType.startsWith('audio/') ? 'audio' : 'document'

const MOST_BYTES = 20 * 1_048_576

/** The content of an answer, unless it is larger than a chat app should send. */
export async function readFileFrom(response: Response): Promise<Buffer> {
  if (!response.ok) throw new Error(`The file didn't come: HTTP ${response.status}.`)
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += part.byteLength
    if (size > MOST_BYTES) throw new Error('The file is too large.')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

/**
 * Fetch a file from the app's own servers. A message names the address, and the key goes along, so it must be one of theirs.
 * @param hosts names, or endings that begin with a dot
 */
export async function fetchFile(address: string, hosts: readonly string[], { fetchFn, headers = {} }: { readonly fetchFn: typeof fetch, readonly headers?: Record<string, string> }): Promise<Buffer> {
  let url = URL.parse(address)
  const first = url?.origin
  const signal = AbortSignal.timeout(60_000)
  for (let hop = 0; hop <= 4; hop += 1) {
    const hostname = url?.hostname ?? ''
    if (url?.protocol !== 'https:' || url.username || url.password || url.port || !hosts.some(host => host.startsWith('.') ? hostname.endsWith(host) : hostname === host)) throw new Error('The file is at an address that isn\'t the app\'s own.')
    const response = await fetchFn(url.href, { headers: url.origin === first ? headers : {}, redirect: 'manual', signal })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.headers.get('location')
      await response.body?.cancel()
      if (!next) break
      url = URL.parse(next, url)
      continue
    }
    if (response.redirected || (hop > 0 && /text\/html/.test(response.headers.get('content-type') ?? ''))) {
      await response.body?.cancel()
      break
    }
    return readFileFrom(response)
  }
  throw new Error('She may not open files there.')
}

/** Only Telegram and Discord make a link out of words with an address behind them. Elsewhere the pages stand below the answer, each once. */
export function sourcesBelow(text: string): string {
  const pages = new Map<string, string>()
  const words = text.replace(/\[(s\d+)\]\((https?:[^()\s]+)\)/g, (_whole, id: string, url: string) => { pages.set(id, url); return `[${id}]` })
  return pages.size === 0 ? text : `${words}\n\n${[...pages].map(([id, url]) => `[${id}] ${url}`).join('\n')}`
}

const SESSION = /^(room:)?(wa|slack|feishu|discord|qq|sms|tg):([^:]+)(?::(\d+\.\d+))?$/
const NAMES = { wa: 'whatsapp', slack: 'slack', feishu: 'feishu', discord: 'discord', qq: 'qq', sms: 'sms', tg: 'telegram' } as const

export interface ChatPlace {
  readonly channel: InboundChatChannel
  readonly id: string
  readonly isRoom: boolean
  /** Slack's thread. */
  readonly thread?: string
}

/** Rooms get their own session ids, so a room never continues a private conversation. */
export const sessionIn = (short: keyof typeof NAMES, id: string, isPrivate: boolean): string => `${isPrivate ? '' : 'room:'}${short}:${id}`

/** Where a conversation takes place, or nothing for one in the app. */
export function placeOf(sessionId: string): ChatPlace | undefined {
  const [, room, short, id, thread] = SESSION.exec(sessionId) ?? []
  if (short === undefined || id === undefined) return undefined
  return { channel: NAMES[short as keyof typeof NAMES], id, isRoom: room !== undefined, ...(thread === undefined ? {} : { thread }) }
}
