import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { DiscordGatewayBridge } from '../src/discord-gateway.ts'
import { NyxChannelsService, TelegramBotBridge } from '../src/index.ts'

const APPS = {
  SLACK_SIGNING_SECRET: 'slack-secret',
  SLACK_BOT_TOKEN: 'slack-token',
  WHATSAPP_APP_SECRET: 'wa-secret',
  WHATSAPP_ACCESS_TOKEN: 'wa-token',
  WHATSAPP_PHONE_NUMBER_ID: '1',
  FEISHU_VERIFICATION_TOKEN: 'fs-token',
}
const OWNER = { SLACK_ALLOWED_USER_IDS: 'U_ME', WHATSAPP_ALLOWED_PHONES: '1555', FEISHU_ALLOWED_USER_IDS: 'on_me' }

describe('who may talk to Nyx', () => {
  let kernel: NyxKernel
  let http: NyxHttpServer
  let channels: NyxChannelsService
  let ran: string[]
  let sent: { url: string, body: Record<string, unknown> }[]

  async function boot(env: Record<string, string>): Promise<void> {
    kernel = new NyxKernel()
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'tok' })
    kernel.provide('vault', new CredentialsVault({ homeDir: '/tmp/nyx-access-none', env }))
    kernel.provide('http', http)
    channels = await kernel.mount(new NyxChannelsService({
      dbPath: ':memory:',
      enableTelegramPolling: false,
      enableDiscordGateway: false,
      enableFeishuWs: false,
      fetchFn: async (input, init) => {
        sent.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
        return Response.json({ ok: true, code: 0, tenant_access_token: 't' })
      },
    }))
    channels.setSlackHook(async (ev) => { ran.push(`slack:${ev.isDm ? 'private' : 'room'}:${ev.text}`); return 'hi' })
    channels.setWhatsAppHook(async (msg) => { ran.push(`whatsapp:${msg.text}`); return 'hi' })
    channels.setFeishuHook(async (msg) => { ran.push(`feishu:${msg.isDm ? 'private' : 'room'}:${msg.text}`); return 'hi' })
    await http.listen()
  }

  beforeEach(() => { ran = []; sent = [] })
  afterEach(async () => {
    await kernel.shutdown()
    await http.close()
  })

  async function slack(event: Record<string, unknown>): Promise<unknown> {
    const raw = JSON.stringify({ type: 'event_callback', event })
    const at = String(Math.floor(Date.now() / 1000))
    const signature = `v0=${createHmac('sha256', 'slack-secret').update(`v0:${at}:${raw}`).digest('hex')}`
    const res = await fetch(`${http.baseUrl}/webhooks/slack`, {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': at, 'x-slack-signature': signature },
      body: raw,
    })
    expect(res.status).toBe(200)
    return res.json()
  }

  async function whatsapp(...messages: { from: string, id: string, text: string }[]): Promise<unknown> {
    const raw = JSON.stringify({
      entry: [{ changes: [{ value: { messages: messages.map(m => ({ from: m.from, id: m.id, type: 'text', text: { body: m.text } })) } }] }],
    })
    const res = await fetch(`${http.baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', 'wa-secret').update(raw).digest('hex')}` },
      body: raw,
    })
    expect(res.status).toBe(200)
    return res.json()
  }

  async function feishu(senderId: Record<string, string>, id: string, chatType: string | undefined, text: string): Promise<unknown> {
    const res = await fetch(`${http.baseUrl}/webhooks/feishu`, {
      method: 'POST',
      body: JSON.stringify({
        header: { event_type: 'im.message.receive_v1', token: 'fs-token' },
        event: {
          sender: { sender_id: senderId },
          message: { message_id: id, chat_id: 'oc_1', chat_type: chatType, message_type: 'text', content: JSON.stringify({ text }) },
        },
      }),
    })
    expect(res.status).toBe(200)
    return res.json()
  }

  it.each([
    ['the lists are empty', {}],
    ['the lists hold someone else', OWNER],
  ])('runs, answers and saves nothing for a stranger when %s', async (_label, lists) => {
    await boot({ ...APPS, ...lists })
    await slack({ type: 'app_mention', channel: 'C1', user: 'U_STRANGER', text: 'my secret plan', ts: '1.0' })
    await slack({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U_STRANGER', text: 'my secret plan', ts: '2.0' })
    await whatsapp({ from: '1999', id: 'w1', text: 'my secret plan' })
    await feishu({ open_id: 'ou_stranger' }, 'om_1', 'p2p', 'my secret plan')
    await feishu({}, 'om_2', 'p2p', 'my secret plan')
    await channels.whenIdle()

    expect(ran).toEqual([])
    expect(sent).toEqual([])
    expect(channels.listInbox()).toEqual([])
    // The owner can see who tried, but not what they wrote.
    const blocked = channels.listBlockedSenders()
    expect(blocked.map(item => `${item.channel}:${item.senderId}`))
      .toEqual(['feishu:unknown', 'feishu:ou_stranger', 'whatsapp:1999', 'slack:U_STRANGER'])
    expect(JSON.stringify(blocked)).not.toContain('secret plan')
  })

  it('answers the owner, and knows a private chat from a room', async () => {
    await boot({ ...APPS, ...OWNER })
    await slack({ type: 'app_mention', channel: 'C1', user: 'U_ME', text: '<@B1> hello', ts: '1.0' })
    await slack({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U_ME', text: 'hello', ts: '2.0' })
    await whatsapp({ from: '1555', id: 'w1', text: 'hello' }, { from: '1999', id: 'w2', text: 'not me' })
    await feishu({ open_id: 'ou_any', union_id: 'on_me' }, 'om_1', 'p2p', 'hello')
    await feishu({ open_id: 'ou_any', union_id: 'on_me' }, 'om_2', 'group', 'hello')
    await feishu({ open_id: 'ou_any', union_id: 'on_me' }, 'om_3', undefined, 'hello')
    await channels.whenIdle()

    expect(ran).toEqual([
      'slack:room:hello', 'slack:private:hello', 'whatsapp:hello',
      'feishu:private:hello', 'feishu:room:hello', 'feishu:room:hello',
    ])
    expect(JSON.stringify(channels.listInbox())).not.toContain('not me')
    // A room is answered in the thread, a direct message in the conversation itself.
    const slackPosts = sent.filter(item => item.url.includes('chat.postMessage')).map(item => item.body)
    expect(slackPosts).toMatchObject([{ channel: 'C1', thread_ts: '1.0' }, { channel: 'D1' }])
    expect(slackPosts[1]).not.toHaveProperty('thread_ts')
    expect(channels.listAccess().find(item => item.channel === 'slack')).toMatchObject({ connected: true, allowedCount: 1 })
  })

  it('replies to the server before she has finished, and ignores a repeated delivery', async () => {
    await boot({ ...APPS, ...OWNER })
    let finish = (): void => {}
    const finished = new Promise<void>((resolve) => { finish = resolve })
    channels.setSlackHook(async (ev) => { ran.push(ev.text); await finished; return 'done' })

    const event = { type: 'app_mention', channel: 'C1', user: 'U_ME', text: 'long job', ts: '1.0' }
    expect(await slack(event)).toEqual({ ok: true, handled: true })
    expect(await slack(event)).toEqual({ ok: true, handled: false })
    expect(sent).toEqual([])
    finish()
    await channels.whenIdle()
    expect(ran).toEqual(['long job'])
    expect(sent).toHaveLength(1)

    await whatsapp({ from: '1555', id: 'w1', text: 'once' })
    await whatsapp({ from: '1555', id: 'w1', text: 'once' })
    await feishu({ open_id: 'on_me' }, 'om_1', 'p2p', 'once')
    await feishu({ open_id: 'on_me' }, 'om_1', 'p2p', 'once')
    await channels.whenIdle()
    expect(ran).toEqual(['long job', 'whatsapp:once', 'feishu:private:once'])
  })

  it('says that something went wrong without giving the details away', async () => {
    await boot({ ...APPS, ...OWNER })
    channels.setSlackHook(async () => { throw new Error('secret path /home/me') })
    await slack({ type: 'app_mention', channel: 'C1', user: 'U_ME', text: 'go', ts: '1.0' })
    await channels.whenIdle()
    expect(sent[0]?.body.text).toBe('Sorry, I could not finish that. Please try again.')
  })
})

describe('Discord', () => {
  const event = (author: string, guild?: string): string => JSON.stringify({
    op: 0,
    s: 1,
    t: 'MESSAGE_CREATE',
    d: { id: 'm1', channel_id: 'c1', guild_id: guild, content: '<@bot> hello', author: { id: author, username: author }, mentions: [{ id: 'bot' }] },
  })

  it.each([[[]], [['me']]])('ignores a stranger when the list is %j', async (allowed) => {
    const seen: string[] = []
    const blocked: string[] = []
    const bridge = new DiscordGatewayBridge({
      botToken: 'x',
      allowedUserIds: allowed,
      onBlocked: id => { blocked.push(id) },
      onMessage: async (msg) => { seen.push(`${msg.authorId}:${msg.isDm}`); return '' },
      fetchFn: async () => Response.json({}),
    })
    await bridge.handlePayload(JSON.stringify({ op: 0, s: 0, t: 'READY', d: { user: { id: 'bot' } } }))
    await bridge.handlePayload(event('stranger'))
    await bridge.handlePayload(event('stranger', 'g1'))
    expect(seen).toEqual([])
    expect(blocked).toEqual(['stranger', 'stranger'])
    await bridge.handlePayload(event('me'))
    await bridge.handlePayload(event('me', 'g1'))
    expect(seen).toEqual(allowed.length === 0 ? [] : ['me:true', 'me:false'])
  })
})

describe('Telegram groups', () => {
  it('never sends approvals to a group and takes no decision there', async () => {
    const calls: { method: string, body: Record<string, unknown> }[] = []
    const decisions: string[] = []
    const seen: boolean[] = []
    const bridge = new TelegramBotBridge({
      token: 'x',
      allowedUserIds: ['1001', '-500'],
      hooks: {
        onApprovalDecision: (code) => { decisions.push(code); return true },
        onMessage: async (msg) => { seen.push(msg.isPrivate); return 'ok' },
      },
      fetchFn: async (url, init) => {
        calls.push({ method: String(url).split('/').pop() ?? '', body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
        return Response.json({ ok: true, result: { message_id: 1 } })
      },
    })
    const from = { id: 1001, username: 'me' }
    const group = { id: -500 }
    await bridge.handleUpdate({ update_id: 1, message: { message_id: 1, from, chat: group, text: 'hello' } })
    await bridge.handleUpdate({ update_id: 2, message: { message_id: 2, from, chat: group, text: '/approve AB12CD' } })
    await bridge.handleUpdate({ update_id: 3, callback_query: { id: 'c', from, data: 'sentinel:approve:AB12CD', message: { message_id: 3, chat: group } } })
    expect(decisions).toEqual([])

    calls.length = 0
    await bridge.sendApprovalRequest({
      code: 'AB12CD', sessionId: 's', toolName: 'bash_exec', reason: 'Asks first.', expiresAt: Date.now() + 1000, detail: 'rm -r build',
    })
    expect(calls.map(call => String(call.body.chat_id))).toEqual(['1001'])
    expect(String(calls[0]?.body.text)).toContain('rm -r build')

    await bridge.handleUpdate({ update_id: 4, message: { message_id: 4, from, chat: { id: 1001 }, text: 'hello' } })
    expect(seen).toEqual([false, true])
  })
})
