/**
 * Discord without a public address: a Gateway v10 WebSocket for what comes in, written with nothing but Node.
 * @module @nyx-os/channels/discord-gateway
 */

import { ChatProblem, fetchFile, kindOf, sessionIn, type ChatFile, type ChatMessage } from './chat.ts'
import { LiveConnection } from './live-connection.ts'

export const DISCORD_API = 'https://discord.com/api/v10'
const FILE_HOSTS = ['cdn.discordapp.com', 'media.discordapp.net']
const INTENTS = 37377 // GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT
const REFUSED_TOKEN = 'Discord doesn\'t know this token. Make a new one under Bot and copy it to here.'
/** Discord closes the line for good with these. Signing in again and again would cost her the token: 1000 times a day are allowed. */
const FINAL: Readonly<Record<number, string>> = {
  4004: REFUSED_TOKEN,
  4010: 'Discord wants her in several parts, which she can\'t do.',
  4011: 'Discord wants her in several parts, which she can\'t do.',
  4012: 'Discord no longer speaks the version that she knows. Update her.',
  4013: 'Discord doesn\'t know what she wants to hear. Update her.',
  4014: 'Turn on "Message Content Intent" for her at discord.com/developers, under Bot. Then connect her once more.',
}

type Fields = Record<string, unknown>
const text = (value: unknown): string => typeof value === 'string' ? value : ''

/** Whose token this is. */
export async function whoOnDiscord(token: string, fetchFn: typeof fetch): Promise<string> {
  const res = await fetchFn(`${DISCORD_API}/users/@me`, { headers: { authorization: `Bot ${token}` }, signal: AbortSignal.timeout(15_000) })
  if (res.status === 401) throw new ChatProblem(REFUSED_TOKEN, { isFinal: true })
  if (!res.ok) throw new ChatProblem(`Discord answers with an error right now (${res.status}). Try again in a few minutes.`)
  return text((await res.json() as { username?: string }).username)
}

export class DiscordGateway extends LiveConnection {
  private readonly token: string
  private readonly onMessage: (msg: ChatMessage) => void
  private readonly fetchFn: typeof fetch
  private seq: number | null = null
  /** With it she gets what she missed after a short break, and it isn't another sign-in. */
  private session: { readonly id: string, readonly url: string } | undefined
  private botId: string | undefined

  constructor({ token, onMessage, fetchFn, firstRetryMs }: { readonly token: string, readonly onMessage: (msg: ChatMessage) => void, readonly fetchFn: typeof fetch, readonly firstRetryMs?: number }) {
    super(firstRetryMs)
    this.token = token
    this.onMessage = onMessage
    this.fetchFn = fetchFn
  }

  protected async dial(): Promise<WebSocket> {
    if (this.session !== undefined && this.session.url !== '') return new WebSocket(`${this.session.url}/?v=10&encoding=json`)
    const res = await this.fetchFn(`${DISCORD_API}/gateway/bot`, { headers: { authorization: `Bot ${this.token}` }, signal: AbortSignal.timeout(15_000) })
    if (res.status === 401) throw new ChatProblem(REFUSED_TOKEN, { isFinal: true })
    if (!res.ok) throw new ChatProblem(`Discord answers with an error right now (${res.status}). She tries again by herself.`)
    const { url, session_start_limit: limit } = await res.json() as { url: string, session_start_limit?: { remaining?: number, reset_after?: number } }
    if (this.session === undefined && limit?.remaining === 0) throw new ChatProblem('Discord allows no more sign-ins today. She tries again by herself.', { waitMs: limit.reset_after ?? 3_600_000 })
    return new WebSocket(`${url.replace(/\/+$/, '')}/?v=10&encoding=json`)
  }

  protected override whyClosed(code: number, wasOpen: boolean): ChatProblem | undefined {
    const words = FINAL[code]
    if (words !== undefined) return new ChatProblem(words, { isFinal: true })
    // These say that the old session is over.
    if (code === 4007 || code === 4009) this.session = undefined
    // The address of a session can go away. Then she asks for one again, and goes on with the session there.
    else if (!wasOpen && this.session !== undefined) this.session = { ...this.session, url: '' }
    return undefined
  }

  protected hear(raw: string | Buffer): void {
    let payload: { op?: number, t?: string | null, s?: number | null, d?: unknown }
    try { payload = JSON.parse(String(raw)) as typeof payload } catch { return }
    if (typeof payload.s === 'number') this.seq = payload.s
    const d = (typeof payload.d === 'object' && payload.d !== null ? payload.d : {}) as Fields
    const beat = (): void => { this.send(JSON.stringify({ op: 1, d: this.seq })) }
    switch (payload.op) {
      case 10:
        this.keepAlive(Number(d.heartbeat_interval ?? 41_250), beat)
        this.send(JSON.stringify(this.session === undefined
          ? { op: 2, d: { token: this.token, intents: INTENTS, properties: { os: 'linux', browser: 'nyx-os', device: 'nyx-os' } } }
          : { op: 6, d: { token: this.token, session_id: this.session.id, seq: this.seq } }))
        return
      case 1: beat(); return
      case 7: this.drop(); return
      case 9:
        if (payload.d !== true) this.session = undefined
        this.drop()
        return
      case 0: break
      default: return
    }
    if (payload.t === 'READY') {
      this.botId = text((d.user as Fields | undefined)?.id)
      if (d.session_id !== undefined) this.session = { id: text(d.session_id), url: text(d.resume_gateway_url).replace(/\/+$/, '') }
      this.ready()
    } else if (payload.t === 'RESUMED') {
      this.ready()
    } else if (payload.t === 'MESSAGE_CREATE') {
      const msg = this.read(d)
      if (msg !== undefined) this.onMessage(msg)
    }
  }

  private read(msg: Fields): ChatMessage | undefined {
    const author = (msg.author ?? {}) as { id?: string, username?: string, bot?: boolean }
    // Joining, pinning and the like are messages too. Only words (0) and answers (19) are meant for her.
    if (author.id === undefined || author.bot === true || ![0, 19].includes(Number(msg.type ?? 0))) return undefined
    const isPrivate = msg.guild_id === undefined || msg.guild_id === null
    const said = text(msg.content)
    const call = new RegExp(`<@!?${this.botId ?? '-'}>`, 'g')
    if (!isPrivate && !call.test(said)) return undefined
    const channelId = text(msg.channel_id)
    if (channelId === '') return undefined
    const files = Array.isArray(msg.attachments) ? msg.attachments as { url?: string, filename?: string, content_type?: string }[] : []
    return {
      channel: 'discord', messageId: text(msg.id), sessionId: sessionIn('discord', channelId, isPrivate),
      senderIds: [author.id], senderName: author.username ?? author.id, isPrivate,
      text: said.replace(call, '').trim(),
      files: files.map(({ url = '', filename, content_type: type = 'application/octet-stream' }): ChatFile => ({
        kind: kindOf(type), mimeType: type.split(';')[0] ?? type, ...(filename === undefined ? {} : { filename }),
        load: () => fetchFile(url, FILE_HOSTS, { fetchFn: this.fetchFn }),
      })),
    }
  }
}
