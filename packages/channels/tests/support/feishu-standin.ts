/** Stands in for Feishu: its sign-in, its long connection with binary frames, its messages and its files. */

import { decodeFrame, encodeFrame, type FeishuFrame } from '../../src/feishu-frames.ts'
import { startSocketStandin, type Line } from './socket-standin.ts'

export const FEISHU = { FEISHU_APP_ID: 'cli_a1b2c3d4e5f6a7b8', FEISHU_APP_SECRET: 'the-secret-of-the-app' }

export async function startFeishuStandin() {
  const frames: FeishuFrame[] = []
  const said: { readonly to: string, readonly kind: string, readonly text: string }[] = []
  const files = new Map<string, Buffer>()
  let live: Line | undefined
  const socket = await startSocketStandin({
    opened: (line) => { live = line },
    hear: (data, line) => {
      if (typeof data === 'string') { line.close(1003); return }
      const frame = decodeFrame(data)
      frames.push(frame)
      if (frame.method === 0 && frame.headers.type === 'ping') line.send(encodeFrame({ ...frame, headers: { type: 'pong' }, payload: Buffer.from('{"PingInterval":120}') }))
    },
  })
  const fetchFn = (async (address: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(address))
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>
    if (url.hostname !== 'open.feishu.cn' && url.hostname !== 'open.larksuite.com') return new Response('', { status: 500 })
    if (url.pathname === '/callback/ws/endpoint') {
      return Response.json(body.AppID === FEISHU.FEISHU_APP_ID && body.AppSecret === FEISHU.FEISHU_APP_SECRET
        ? { code: 0, msg: '', data: { URL: `${socket.url}/ws/v2?device_id=7&service_id=33554678`, ClientConfig: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 } } }
        : { code: 514, msg: 'auth failed' })
    }
    if (url.pathname.endsWith('/tenant_access_token/internal')) return Response.json(body.app_id === FEISHU.FEISHU_APP_ID && body.app_secret === FEISHU.FEISHU_APP_SECRET ? { code: 0, msg: 'ok', tenant_access_token: 't-1', expire: 7200 } : { code: 10_014, msg: 'app secret invalid' })
    // Feishu answers most refusals with HTTP 200 or 400 and a code of its own.
    if (new Headers(init?.headers).get('authorization') !== 'Bearer t-1') return Response.json({ code: 99_991_663, msg: 'Invalid access token' }, { status: 400 })
    const file = /\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(url.pathname)
    if (file !== null) { const content = files.get(`${file[2]}:${url.searchParams.get('type')}`); return content === undefined ? Response.json({ code: 234_001, msg: 'Invalid request param.' }, { status: 400 }) : new Response(new Uint8Array(content)) }
    said.push({ to: body.receive_id ?? '', kind: url.searchParams.get('receive_id_type') ?? '', text: (JSON.parse(body.content ?? '{}') as { text: string }).text })
    return Response.json({ code: 0, msg: 'success', data: { message_id: 'om_out' } })
  }) as typeof fetch
  let next = 1
  return {
    fetchFn, frames, said, files, lines: socket.lines,
    /** Somebody writes to the bot. Long events come in several frames. */
    write(from: string, type: string, content: object, { pieces = 1, id = `om_${next++}`, chat = 'p2p' }: { pieces?: number, id?: string, chat?: string } = {}): string {
      const payload = Buffer.from(JSON.stringify({ schema: '2.0', header: { event_id: `e-${id}`, event_type: 'im.message.receive_v1' }, event: {
        sender: { sender_type: 'user', sender_id: { open_id: from } }, message: { message_id: id, chat_id: `oc_${from}`, chat_type: chat, message_type: type, content: JSON.stringify(content) },
      } }))
      const size = Math.ceil(payload.length / pieces)
      for (let at = 0; at < pieces; at += 1) {
        live?.send(encodeFrame({ seqId: 18_446_744_073_709_551_610n, logId: 7_293_847_239_847_239_847n, service: 33_554_678, method: 1, headers: { type: 'event', message_id: `frame-${id}`, sum: String(pieces), seq: String(at), trace_id: 'x' }, payload: payload.subarray(at * size, (at + 1) * size), logIdNew: 'log' }))
      }
      return id
    },
    /** What she said back to each event. */
    acknowledged: () => frames.filter(frame => frame.method === 1),
    cut(): void { live?.close(1001) },
    close: socket.close,
  }
}
