/**
 * QQ through a OneBot v11 server of the owner, such as NapCat or Lagrange. QQ has no interface for private accounts, so
 * that program signs in there, and she talks with it over one WebSocket: events come in, and calls go out.
 * @module @nyx-os/channels/onebot
 */

import { guardedFetch } from '@nyx-os/kernel'
import { ChatProblem, readFileFrom, sessionIn, type ChatFile, type ChatMessage } from './chat.ts'
import { LiveConnection } from './live-connection.ts'
import { sendPieces } from './pieces.ts'

const REFUSED = 'The OneBot server didn\'t take this access token. Copy it again from its settings.'

interface Part { readonly type?: string, readonly data?: Readonly<Record<string, string | undefined>> }
interface Answer { readonly status?: string, readonly retcode?: number, readonly data?: unknown, readonly message?: string, readonly wording?: string, readonly echo?: unknown }
interface Event {
  readonly post_type?: string, readonly message_type?: string, readonly sub_type?: string, readonly message_id?: number | string, readonly self_id?: number | string
  readonly user_id?: number | string, readonly group_id?: number | string, readonly message?: string | readonly Part[], readonly sender?: { readonly nickname?: string, readonly card?: string }
}

const plain = (value: string): string => value.replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&#44;', ',').replaceAll('&amp;', '&')

/** Older servers write a message as one line, with pictures and names in square brackets. */
export function readCqCode(line: string): Part[] {
  const parts: Part[] = []
  let last = 0
  for (const match of line.matchAll(/\[CQ:([\w-]+)((?:,[^\],]+)*)\]/g)) {
    if (match.index > last) parts.push({ type: 'text', data: { text: plain(line.slice(last, match.index)) } })
    parts.push({ type: match[1] ?? '', data: Object.fromEntries((match[2] ?? '').split(',').filter(Boolean).map((pair) => { const at = pair.indexOf('='); return [pair.slice(0, at), plain(pair.slice(at + 1))] })) })
    last = match.index + match[0].length
  }
  if (last < line.length) parts.push({ type: 'text', data: { text: plain(line.slice(last)) } })
  return parts
}

/** An address as the owner types it, for the WebSocket. */
export function oneBotAddress(typed: string): string | undefined {
  const address = typed.trim().replace(/^http/i, 'ws')
  const whole = /^wss?:\/\//i.test(address) ? address : `ws://${address}`
  return URL.canParse(whole) && new URL(whole).hostname !== '' ? new URL(whole).href : undefined
}

export class OneBotConnection extends LiveConnection {
  /** The name of her account there. */
  name = ''
  private readonly address: string
  private readonly token: string
  private readonly onMessage: (msg: ChatMessage) => void
  private readonly openFile: (url: string) => Promise<Response>
  private readonly calls = new Map<string, (answer: Answer) => void>()
  private nextCall = 1
  /** Counts the lines, so that a late answer about an old one doesn't end the one after it. */
  private line = 0

  constructor({ address, token, onMessage, openFile, firstRetryMs }: {
    readonly address: string, readonly token: string, readonly onMessage: (msg: ChatMessage) => void
    readonly openFile?: (url: string) => Promise<Response>, readonly firstRetryMs?: number
  }) {
    super(firstRetryMs)
    this.address = address
    this.token = token
    this.onMessage = onMessage
    // The message names the address, so it must not lead into the owner's own network.
    this.openFile = openFile ?? (url => guardedFetch(new URL(url), { headers: {}, signal: AbortSignal.timeout(60_000) }))
  }

  protected async dial(): Promise<WebSocket> {
    return new WebSocket(this.address, { headers: { authorization: `Bearer ${this.token}` } } as unknown as string)
  }

  protected override async whyClosed(_code: number, wasOpen: boolean): Promise<ChatProblem | undefined> {
    if (wasOpen) return undefined
    // A WebSocket doesn't say why it didn't open, but the same door answers an ordinary question.
    const status = await fetch(this.address.replace(/^ws/, 'http'), { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(5000) }).then(async (res) => { await res.body?.cancel(); return res.status }, () => 0)
    return status === 401 || status === 403 ? new ChatProblem(REFUSED, { isFinal: true }) : new ChatProblem('No OneBot server answers at this address. Look whether it runs with its WebSocket server on, and whether your server can reach it.')
  }

  protected override lost(): void {
    this.line += 1
    for (const end of this.calls.values()) end({ status: 'failed', wording: 'The connection was lost.' })
  }

  protected override opened(): void {
    const { line } = this
    this.call('get_login_info').then((data) => {
      const { nickname, user_id: id } = data as { nickname?: string, user_id?: number }
      this.name = nickname ?? String(id ?? '')
      this.ready()
      this.keepAlive(60_000, () => { this.call('get_status').catch(() => undefined) })
    }).catch(() => { if (line === this.line) this.drop() })
  }

  protected hear(raw: string | Buffer): void {
    let said: Answer & Event
    try { said = JSON.parse(String(raw)) as Answer & Event } catch { return }
    if (said.echo !== undefined && said.echo !== null) { this.calls.get(String(said.echo))?.(said); return }
    // Some servers open the line first and refuse the token then.
    if (said.post_type === undefined && [1401, 1403].includes(said.retcode ?? 0)) { this.refuse(REFUSED); return }
    if (said.post_type !== 'message') return
    const msg = this.read(said)
    if (msg !== undefined) this.onMessage(msg)
  }

  /** Ask the server to do something. It answers each call with a code of its own, also when nothing came of it. */
  async call(action: string, params: object = {}): Promise<unknown> {
    const echo = `nyx-${this.nextCall++}`
    const answer = await new Promise<Answer>((resolve, reject) => {
      const end = (): void => { clearTimeout(timer); this.calls.delete(echo) }
      const timer = setTimeout(() => { end(); reject(new ChatProblem('The OneBot server didn\'t answer in time.')) }, 20_000)
      this.calls.set(echo, (said) => { end(); resolve(said) })
      if (!this.send(JSON.stringify({ action, params, echo }))) { end(); reject(new ChatProblem('QQ isn\'t connected right now. Nyx will reconnect automatically.')) }
    })
    // 1 means that the server took it and does it later.
    if (answer.status === 'failed' || ![0, 1].includes(answer.retcode ?? 0)) throw new ChatProblem(`QQ said no: ${(answer.wording || answer.message || `error ${answer.retcode}`).slice(0, 160)}`)
    return answer.data
  }

  async sendText(id: string, isGroup: boolean, text: string): Promise<{ ok: boolean, error?: string }> {
    // As parts, so that square brackets in her words stay words.
    return sendPieces<{ ok: boolean, error?: string }>(text, 3000, sent => sent.ok, piece => this.call(isGroup ? 'send_group_msg' : 'send_private_msg', { [isGroup ? 'group_id' : 'user_id']: Number(id), message: [{ type: 'text', data: { text: piece } }] })
      .then(() => ({ ok: true }), (error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) })))
  }

  private read(event: Event): ChatMessage | undefined {
    const [sender, self] = [String(event.user_id ?? ''), String(event.self_id ?? '')]
    const isPrivate = event.message_type === 'private'
    if (sender === '' || sender === self || event.sub_type === 'notice' || event.sub_type === 'anonymous') return undefined
    const parts = typeof event.message === 'string' ? readCqCode(event.message) : event.message ?? []
    // In a group she answers only who calls her by name.
    if (!isPrivate && !parts.some(part => part.type === 'at' && String(part.data?.qq) === self)) return undefined
    return {
      channel: 'qq', messageId: String(event.message_id ?? ''), sessionId: sessionIn('qq', isPrivate ? sender : String(event.group_id ?? ''), isPrivate),
      senderIds: [sender], senderName: event.sender?.card || event.sender?.nickname || sender, isPrivate,
      text: parts.filter(part => part.type === 'text').map(part => part.data?.text ?? '').join('').trim(),
      files: parts.flatMap(part => this.fileIn(part)),
    }
  }

  private fileIn({ type = '', data = {} }: Part): ChatFile[] {
    const kinds: Readonly<Record<string, readonly [ChatFile['kind'], string]>> = { image: ['image', 'image/jpeg'], record: ['audio', 'audio/mpeg'], file: ['document', 'application/octet-stream'], video: ['document', 'video/mp4'] }
    const found = Object.hasOwn(kinds, type) ? kinds[type] : undefined
    if (found === undefined) return []
    const [kind, mimeType] = found
    return [{
      kind, mimeType, ...(kind === 'document' ? { filename: data.name ?? data.file ?? 'file' } : {}),
      load: async () => {
        // QQ's own kind of sound is read by nobody else, so the server turns it into MP3 where it can.
        if (type === 'record') {
          const { base64 } = await this.call('get_record', { file: data.file, out_format: 'mp3' }).catch(() => ({})) as { base64?: string }
          if (base64 !== undefined && base64 !== '') return Buffer.from(base64, 'base64')
        }
        if (!/^https?:\/\//.test(data.url ?? '')) throw new Error('The server gives no address for this file.')
        return readFileFrom(await this.openFile(data.url ?? ''))
      },
    }]
  }
}
