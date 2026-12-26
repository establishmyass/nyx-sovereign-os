/** Stands in for Discord: its gateway, which closes the line with a code when something is wrong, and what she asks over HTTP. */

import { startSocketStandin, type Line } from './socket-standin.ts'

export const DISCORD_TOKEN = 'the-token-of-the-bot'

export async function startDiscordStandin({ intentIsOn = true }: { readonly intentIsOn?: boolean } = {}) {
  const said: { readonly channel: string, readonly text: string }[] = []
  /** How each line signed in: with the token, or going on with the session from before. */
  const signIns: string[] = []
  const pictures = new Map<string, Buffer>()
  let live: Line | undefined
  let seq = 0
  let beatEveryMs = 41_250
  /** The address of a session, which can go away while the front door still stands. */
  let sessionUrl: string | undefined
  let isDumb = false
  const event = (t: string, d: object): void => { seq += 1; live?.send(JSON.stringify({ op: 0, s: seq, t, d })) }
  const gateway = await startSocketStandin({
    opened: (line) => { line.send(JSON.stringify({ op: 10, s: null, t: null, d: { heartbeat_interval: beatEveryMs } })) },
    hear: (data, line) => {
      const { op, d } = JSON.parse(String(data)) as { op: number, d: { token?: string, session_id?: string, intents?: number } }
      if (isDumb) return
      if (op === 1) { line.send(JSON.stringify({ op: 11 })); return }
      if (op !== 2 && op !== 6) return
      signIns.push(op === 2 ? 'identify' : `resume ${d.session_id}`)
      if (d.token !== DISCORD_TOKEN) { line.close(4004); return }
      if (!intentIsOn) { line.close(4014); return }
      live = line
      if (op === 2) event('READY', { v: 10, user: { id: '900', username: 'luna', bot: true }, session_id: 's1', resume_gateway_url: sessionUrl ?? gateway.url })
      else event('RESUMED', {})
    },
  })
  const fetchFn = (async (address: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(address))
    if (url.hostname === 'cdn.discordapp.com') { const picture = pictures.get(url.pathname); return picture === undefined ? new Response('', { status: 404 }) : new Response(new Uint8Array(picture)) }
    if (url.hostname !== 'discord.com') return new Response('', { status: 500 })
    if (new Headers(init?.headers).get('authorization') !== `Bot ${DISCORD_TOKEN}`) return Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 })
    const path = url.pathname.replace('/api/v10', '')
    const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string, recipient_id?: string }
    if (path === '/users/@me') return Response.json({ id: '900', username: 'luna' })
    if (path === '/gateway/bot') return Response.json({ url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000 - signIns.length, reset_after: 1000, max_concurrency: 1 } })
    if (path === '/users/@me/channels') return Response.json({ id: `dm-${body.recipient_id}` })
    const channel = /^\/channels\/([^/]+)\/messages$/.exec(path)?.[1]
    if (channel === undefined) return Response.json({ message: '404: Not Found', code: 0 }, { status: 404 })
    if ((body.content ?? '') === '' || (body.content ?? '').length > 2000) return Response.json({ message: 'Invalid Form Body', code: 50_035 }, { status: 400 })
    said.push({ channel, text: body.content ?? '' })
    return Response.json({ id: String(said.length) })
  }) as typeof fetch
  let nextId = 1
  return {
    fetchFn, said, signIns, pictures,
    /** Somebody writes to the bot, alone or in a room of a server. */
    write(author: string, content: string, { room, attachments = [], type = 0 }: { room?: string, attachments?: object[], type?: number } = {}): void {
      event('MESSAGE_CREATE', { id: String(nextId++), type, channel_id: room ?? `dm-${author}`, ...(room === undefined ? {} : { guild_id: 'g1' }), content, author: { id: author, username: `name-${author}` }, attachments })
    },
    /** The line breaks, as when a server at Discord starts again. */
    cut(code = 4000): void { live?.close(code) },
    beatEvery(ms: number): void { beatEveryMs = ms },
    /** From now on it hears everything and says nothing, like a line whose other end is gone. */
    fallSilent(is: boolean): void { isDumb = is },
    sendSessionsTo(url: string): void { sessionUrl = url },
    close: gateway.close,
  }
}
