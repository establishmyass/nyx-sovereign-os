/**
 * Zero-dependency Discord Gateway v10 WebSocket client (`wss://gateway.discord.gg`)
 * enabling zero-public-IP DM and @mention replies using native Node WebSocket.
 * @module @nyx-os/channels/discord-gateway
 */

import { sendPieces } from './pieces.ts'

export interface DiscordInboundMessage {
  readonly id: string
  readonly channelId: string
  readonly authorId: string
  readonly authorName: string
  readonly content: string
  readonly isDm: boolean
}

export class DiscordGatewayBridge {
  private readonly botToken: string
  private readonly allowedUserIds: ReadonlySet<string>
  private readonly onBlocked: ((userId: string, userName: string) => void) | undefined
  private readonly onMessage: (msg: DiscordInboundMessage) => Promise<string>
  private readonly fetchFn: typeof fetch
  private ws: WebSocket | undefined
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private seq: number | null = null
  private botUserId: string | undefined
  private stopped = false

  constructor(options: {
    readonly botToken: string
    /** The owner's Discord user ids. Nobody else gets an answer, so an empty list lets nobody in. */
    readonly allowedUserIds: readonly string[]
    readonly onBlocked?: (userId: string, userName: string) => void
    readonly onMessage: (msg: DiscordInboundMessage) => Promise<string>
    readonly fetchFn?: typeof fetch
  }) {
    this.botToken = options.botToken
    this.allowedUserIds = new Set(options.allowedUserIds)
    this.onBlocked = options.onBlocked
    this.onMessage = options.onMessage
    this.fetchFn = options.fetchFn ?? fetch
  }

  start(): void {
    if (this.stopped || typeof WebSocket === 'undefined') return
    const ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json')
    ws.addEventListener('message', (ev) => {
      void this.handlePayload(typeof ev.data === 'string' ? ev.data : String(ev.data))
    })
    ws.addEventListener('close', () => {
      this.clearHeartbeat()
      if (!this.stopped) {
        setTimeout(() => { this.start() }, 5_000).unref?.()
      }
    })
    this.ws = ws
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  /** Process one gateway payload. Public so tests can use it without a connection. */
  async handlePayload(raw: string): Promise<void> {
    let payload: { op?: number; t?: string | null; s?: number | null; d?: Record<string, unknown> | null }
    try {
      payload = JSON.parse(raw) as typeof payload
    } catch {
      return
    }
    if (typeof payload.s === 'number') this.seq = payload.s

    if (payload.op === 10 && payload.d) {
      const intervalMs = Math.max(10_000, Number(payload.d.heartbeat_interval ?? 41_250))
      this.clearHeartbeat()
      this.heartbeatTimer = setInterval(() => {
        this.ws?.send(JSON.stringify({ op: 1, d: this.seq }))
      }, intervalMs)
      this.heartbeatTimer.unref?.()
      this.ws?.send(JSON.stringify({
        op: 2,
        d: {
          token: this.botToken,
          intents: 37377, // GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT
          properties: { os: 'linux', browser: 'nyx-os', device: 'nyx-os' },
        },
      }))
      return
    }

    if (payload.op === 0 && payload.t === 'READY' && payload.d) {
      const user = payload.d.user as { id?: string } | undefined
      this.botUserId = user?.id
      return
    }

    if (payload.op === 0 && payload.t === 'MESSAGE_CREATE' && payload.d) {
      const msg = payload.d
      const author = msg.author as { id?: string; username?: string; bot?: boolean } | undefined
      if (!author?.id || author.bot === true) return
      const isDm = msg.guild_id === undefined || msg.guild_id === null
      const rawContent = typeof msg.content === 'string' ? msg.content : ''
      const mentioned = this.botUserId !== undefined && rawContent.includes(`<@${this.botUserId}>`)
      if (!isDm && !mentioned) return
      if (!this.allowedUserIds.has(author.id)) {
        this.onBlocked?.(author.id, author.username ?? author.id)
        return
      }
      const cleaned = this.botUserId
        ? rawContent.replaceAll(`<@${this.botUserId}>`, '').replaceAll(`<@!${this.botUserId}>`, '').trim()
        : rawContent.trim()
      if (!cleaned) return
      const channelId = String(msg.channel_id ?? '')
      if (!channelId) return
      const reply = await this.onMessage({
        id: String(msg.id ?? ''),
        channelId,
        authorId: author.id,
        authorName: author.username ?? author.id,
        content: cleaned,
        isDm,
      }).catch(() => '')
      if (reply.trim().length > 0) {
        await sendPieces<Response | undefined>(reply, 2000, res => res?.ok === true, piece => this.fetchFn(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bot ${this.botToken}`,
          },
          body: JSON.stringify({ content: piece }),
          signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined))
      }
    }
  }

  stop(): void {
    this.stopped = true
    this.clearHeartbeat()
    this.ws?.close()
    this.ws = undefined
  }
}
