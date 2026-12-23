import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxHttpServer, NyxKernel, ToolRegistry } from '@nyx-os/kernel'
import { NyxPulseService } from '@nyx-os/pulse'
import { NyxChannelsService, TelegramBotBridge } from '../src/index.ts'

describe('@nyx-os/channels', () => {
  let kernel: NyxKernel | undefined
  let http: NyxHttpServer | undefined

  afterEach(async () => {
    if (kernel !== undefined) {
      await kernel.shutdown()
      kernel = undefined
    }
    if (http !== undefined) {
      await http.close()
      http = undefined
    }
  })

  it('verifies inbound HMAC webhooks and GitHub X-Hub-Signature-256', async () => {
    kernel = new NyxKernel()
    const vault = new CredentialsVault({
      homeDir: '/tmp/nyx-channels-test-none',
      env: { SOVEREIGN_INBOUND_SECRET: 'inbound-sec', GITHUB_WEBHOOK_SECRET: 'gh-sec' },
    })
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'tok' })
    const tools = new ToolRegistry(kernel)
    kernel.provide('vault', vault)
    kernel.provide('http', http)
    kernel.provide('tools', tools)

    await kernel.mount(new NyxPulseService({ watchdogIntervalMs: 0 }))
    const channels = await kernel.mount(new NyxChannelsService({ dbPath: ':memory:', enableTelegramPolling: false }))
    await http.listen()
    expect(tools.list().length).toBe(5) // 2 pulse + 3 channels

    const raw = JSON.stringify({ source: 'ci', title: 'Build done', body: 'ok', urgency: 'normal' })
    const sig = `sha256=${createHmac('sha256', 'inbound-sec').update(raw).digest('hex')}`
    const bad = await fetch(`${http.baseUrl}/nyx/webhooks/inbound`, { method: 'POST', body: raw })
    expect(bad.status).toBe(401)
    const ok = await fetch(`${http.baseUrl}/nyx/webhooks/inbound`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nyx-signature': sig },
      body: raw,
    })
    expect(ok.status).toBe(200)

    const ghRaw = JSON.stringify({ action: 'opened', repository: { full_name: 'establishmyass/nyx-os' } })
    const ghSig = `sha256=${createHmac('sha256', 'gh-sec').update(ghRaw).digest('hex')}`
    const ghBad = await fetch(`${http.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: { 'x-github-event': 'issues', 'x-hub-signature-256': 'sha256=deadbeef' },
      body: ghRaw,
    })
    expect(ghBad.status).toBe(401)
    const ghOk = await fetch(`${http.baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: { 'x-github-event': 'issues', 'x-hub-signature-256': ghSig },
      body: ghRaw,
    })
    expect(ghOk.status).toBe(200)
    expect(channels.listInbox(10)).toHaveLength(2)
  })

  it('enforces Telegram allowlist and handles inline Sentinel approval callbacks', async () => {
    const sent: { method: string; body: Record<string, unknown> }[] = []
    const decisions: string[] = []
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      const method = url.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      sent.push({ method, body })
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 })
    }
    const bridge = new TelegramBotBridge({
      token: 'bot-tok',
      allowedUserIds: ['1001'],
      fetchFn: mockFetch,
      hooks: {
        onMessage: async ({ text }) => `echo:${text}`,
        onApprovalDecision: (code, action) => {
          decisions.push(`${code}:${action}`)
          return true
        },
      },
    })

    // Unauthorized user must be dropped.
    await bridge.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 9999 }, from: { id: 9999 }, text: 'hi' } })
    expect(sent).toHaveLength(0)

    await bridge.handleUpdate({ update_id: 2, message: { message_id: 2, chat: { id: 1001 }, from: { id: 1001 }, text: 'hello' } })
    expect(sent[0]?.body.text).toBe('echo:hello')

    await bridge.handleUpdate({
      update_id: 3,
      callback_query: {
        id: 'cb1',
        from: { id: 1001, username: 'owner' },
        data: 'sentinel:trust:AB12CD',
        message: { message_id: 9, chat: { id: 1001 } },
      },
    })
    expect(decisions).toEqual(['AB12CD:trust'])
  })
})
