/**
 * Feishu's long connection: she calls Feishu, so nobody has to reach her from outside. It works for an app that the
 * owner made for themselves, with "Receive events through persistent connection" chosen in its settings.
 * @module @nyx-os/channels/feishu-connection
 */

import { ChatProblem, type ChatMessage } from './chat.ts'
import { decodeFrame, encodeFrame, type FeishuFrame } from './feishu-frames.ts'
import { readFeishuEvent, type FeishuWay } from './feishu.ts'
import { LiveConnection } from './live-connection.ts'

const REFUSED = new Map([
  [403, 'Feishu doesn\'t let this app connect. Look whether it is published and has the bot switched on.'],
  [514, 'Feishu doesn\'t know this App ID with this secret. Copy both again.'],
])
const MOST_OPEN = 50

export class FeishuConnection extends LiveConnection {
  private readonly way: FeishuWay
  private readonly onMessage: (msg: ChatMessage) => void
  private service = 0
  private everyMs = 120_000
  /** Long events come in several frames. */
  private readonly parts = new Map<string, (Buffer | undefined)[]>()

  constructor(way: FeishuWay, onMessage: (msg: ChatMessage) => void, firstRetryMs?: number) {
    super(firstRetryMs)
    this.way = way
    this.onMessage = onMessage
  }

  protected async dial(): Promise<WebSocket> {
    const { api, appId, appSecret, fetchFn } = this.way
    const res = await fetchFn(`${api}/callback/ws/endpoint`, {
      method: 'POST', headers: { 'content-type': 'application/json', locale: 'zh' },
      body: JSON.stringify({ AppID: appId, AppSecret: appSecret }), signal: AbortSignal.timeout(15_000),
    })
    const { code, msg = '', data } = await res.json() as { code?: number, msg?: string, data?: { URL?: string, ClientConfig?: { PingInterval?: number } } }
    const refused = REFUSED.get(code ?? res.status)
    if (refused !== undefined) throw new ChatProblem(refused, { isFinal: true })
    if (code !== 0 || data?.URL === undefined) throw new ChatProblem(`Feishu said no: ${msg.slice(0, 160) || `error ${code ?? res.status}`}`)
    this.service = Number(new URL(data.URL).searchParams.get('service_id') ?? 0)
    this.pace(data.ClientConfig?.PingInterval)
    return new WebSocket(data.URL)
  }

  private pace(seconds: number | undefined): void { if (seconds !== undefined && seconds > 0) this.everyMs = seconds * 1000 }

  protected override opened(): void {
    const ping = (): void => { this.send(encodeFrame({ seqId: 0n, logId: 0n, service: this.service, method: 0, headers: { type: 'ping' } })) }
    ping()
    this.keepAlive(this.everyMs, ping)
    this.ready()
  }

  protected hear(data: string | Buffer): void {
    if (typeof data === 'string') return
    let frame: FeishuFrame
    try { frame = decodeFrame(data) } catch { return }
    if (frame.method !== 1 || frame.headers.type !== 'event') return
    const whole = this.collect(frame)
    if (whole === undefined) return
    // Feishu sends an event again when it hears nothing for three seconds, so this doesn't wait for her answer.
    this.send(encodeFrame({ ...frame, headers: { ...frame.headers, biz_rt: '0' }, payload: Buffer.from('{"code":200}') }))
    try {
      const msg = readFeishuEvent(JSON.parse(whole.toString('utf8')) as Record<string, unknown>, this.way)
      if (msg !== undefined) this.onMessage(msg)
    } catch { /* An event that nobody can read. */ }
  }

  private collect({ headers, payload = Buffer.alloc(0) }: FeishuFrame): Buffer | undefined {
    const [sum, seq] = [Number(headers.sum ?? 1), Number(headers.seq ?? 0)]
    if (sum <= 1) return payload
    if (!Number.isInteger(sum) || !Number.isInteger(seq) || sum > 1000 || seq < 0 || seq >= sum) return undefined
    const id = headers.message_id ?? ''
    const parts = this.parts.get(id) ?? Array.from<Buffer | undefined>({ length: sum })
    parts[seq] = Buffer.from(payload)
    this.parts.set(id, parts)
    if (parts.length !== sum || parts.includes(undefined)) {
      const [oldest] = this.parts.keys()
      if (this.parts.size > MOST_OPEN && oldest !== undefined) this.parts.delete(oldest)
      return undefined
    }
    this.parts.delete(id)
    return Buffer.concat(parts as Buffer[])
  }
}
