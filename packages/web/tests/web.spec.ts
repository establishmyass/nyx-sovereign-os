import { createDecipheriv, createECDH, createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxAgentService } from '@nyx-os/agent'
import { CredentialsVault, NyxHttpServer, NyxKernel, SystemPromptRegistry, ToolRegistry } from '@nyx-os/kernel'
import { NyxLlmService } from '@nyx-os/llm'
import { NyxMemoryService } from '@nyx-os/memory'
import { NyxRouterService } from '@nyx-os/router'
import { NyxSentinelService } from '@nyx-os/sentinel'
import { NyxWebService, createVapidAuthHeader, encryptWebPushPayload, getOrCreateVapidKeys } from '../src/index.ts'

describe('@nyx-os/web', () => {
  const TOKEN = 'web-secret-99'
  let kernel: NyxKernel
  let http: NyxHttpServer
  let folder: string

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-web-'))
    kernel = new NyxKernel()
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: TOKEN })
    kernel.provide('http', http)
    kernel.provide('prompts', new SystemPromptRegistry())
    kernel.provide('tools', new ToolRegistry(kernel))
    kernel.provide('vault', new CredentialsVault({ homeDir: folder, masterKey: 'web-vault-master' }))
    const llm = await kernel.mount(new NyxLlmService())
    llm.setDriver('anthropic', async function* () {
      yield { type: 'text-delta', delta: 'Hello from Nyx Web!' }
      yield { type: 'done', stopReason: 'end_turn', routeUsed: 'anthropic/claude-opus-5-5' }
    })
    await kernel.mount(new NyxMemoryService({ path: ':memory:' }))
    await kernel.mount(new NyxSentinelService({ auditDbPath: ':memory:' }))
    await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
    await kernel.mount(new NyxAgentService({ dbPath: ':memory:', workspaceRoot: folder, schedulerIntervalMs: 0 }))
    await kernel.mount(new NyxWebService())
    await http.listen()
  })

  afterEach(async () => {
    await kernel.shutdown()
    await http.close()
    rmSync(folder, { recursive: true, force: true })
  })

  const get = (path: string, options: RequestInit = {}): Promise<Response> => fetch(http.baseUrl + path, { ...options, headers: { authorization: `Bearer ${TOKEN}` } })

  it('requires sign-in and an explicit mailbox choice before changing a default sender', async () => {
    const path = '/api/nyx/account/default-sender'
    const id = 'ab1290ef'
    const calls: [string, boolean][] = []
    kernel.provide('forge', { accounts: { setDefaultSender(key: string, enabled: boolean) {
      if (key !== id) throw new Error('This mailbox is no longer available. Refresh and try again.')
      calls.push([key, enabled])
    } } })
    const submit = (data: unknown) => get(path, { method: 'POST', body: JSON.stringify(data) })
    expect((await fetch(http.baseUrl + path, { method: 'POST', body: JSON.stringify({ id, enabled: true }) })).status).toBe(401)
    for (const body of [{}, { id }, { enabled: true }, { id: ' ', enabled: true }, { id: 'test@example.com', enabled: true },
      { id, enabled: 'false' }, { id, enabled: 1 }, { id, enabled: null }, { id, enabled: true, isHers: true }]) {
      expect((await submit(body)).status).toBe(400)
    }
    const stale = await submit({ id: '00000000', enabled: false })
    expect(stale.status).toBe(400)
    expect(await stale.json()).toMatchObject({ ok: false, error: 'This mailbox is no longer available. Refresh and try again.' })
    expect(calls).toEqual([])
    for (const enabled of [true, false]) expect(await (await submit({ id, enabled })).json()).toEqual({ ok: true, saved: true })
    expect(calls).toEqual([[id, true], [id, false]])
  })

  it('says that it runs to everybody, and everything else only after the sign-in', async () => {
    const health = await fetch(`${http.baseUrl}/api/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true, name: 'Nyx OS', version: '5.0.0' })
    for (const path of ['/', '/api/sessions', '/api/sessions/search?q=x', '/api/events/stream', '/api/browser/frame', '/api/push/vapid-public-key']) {
      expect(`${path} ${(await fetch(http.baseUrl + path)).status}`).toBe(`${path} 401`)
    }
    const entered = await fetch(`${http.baseUrl}/?token=${TOKEN}`)
    expect(entered.status).toBe(200)
    expect(entered.headers.get('set-cookie')).toContain('nyx_session=')
    const icon = await fetch(`${http.baseUrl}/icon.svg`)
    expect(icon.headers.get('content-type')).toContain('image/svg+xml')
    expect(await icon.text()).toContain('<svg')
  })

  it('answers no address of the earlier apps', async () => {
    for (const path of ['/cockpit', '/sovereign', '/playbooks', '/devices', '/next', '/next/', '/api/overview', '/cockpit/api/overview']) expect([path, (await get(path)).status]).toEqual([path, 404])
    for (const path of ['/activity', '/plans', '/library']) expect([path, (await get(path)).status]).toEqual([path, 200])
    expect((await get('/api/action', { method: 'POST', body: '{}' })).status).toBe(404)
  })

  it('finds, lists and deletes chats', async () => {
    const agent = kernel.require<NyxAgentService>('agent')
    await agent.chat({ sessionId: 'app-1', message: 'hi nyx zenith_token_42' })
    expect(await (await get('/api/sessions')).json()).toMatchObject({ ok: true, sessions: [{ id: 'app-1' }] })
    expect((await (await get('/api/sessions/search?q=zenith_token_42')).json() as { hits: unknown[] }).hits.length).toBeGreaterThanOrEqual(1)
    expect(await (await get('/api/sessions?id=app-1', { method: 'DELETE' })).json()).toEqual({ ok: true, deleted: true })
    expect(await (await get('/api/sessions')).json()).toEqual({ ok: true, sessions: [] })
  })

  it('shows a shared page in a frame of its own, away from the app', async () => {
    const agent = kernel.require<NyxAgentService>('agent')
    const { id } = agent.library.addPage({ title: 'HTML Test', kind: 'html-dashboard', content: '<h1>Hello</h1>' })
    const shared = await fetch(http.baseUrl + agent.shareItem(id, 1).path)
    expect(shared.status).toBe(200)
    const rules = shared.headers.get('content-security-policy') ?? ''
    expect(rules).toContain('sandbox allow-scripts')
    expect(rules).not.toContain('allow-same-origin')
  })

  it('says plainly when no browser runs', async () => {
    const frame = await get('/api/browser/frame')
    expect(frame.status).toBe(200)
    expect(await frame.json()).toMatchObject({ ok: false })
  })

  it('encrypts alerts so that only the device can read them', () => {
    const uaEcdh = createECDH('prime256v1')
    uaEcdh.generateKeys()
    const uaPub = uaEcdh.getPublicKey()
    const authSecret = randomBytes(16)
    const plainJson = JSON.stringify({ title: 'Nyx Alert', body: 'Approve action' })
    const packet = encryptWebPushPayload(plainJson, uaPub.toString('base64url'), authSecret.toString('base64url'))
    const salt = packet.subarray(0, 16)
    const idlen = packet[20]!
    const asPub = packet.subarray(21, 21 + idlen)
    const bodyCt = packet.subarray(21 + idlen)
    const shared = uaEcdh.computeSecret(asPub)
    const prkKey = createHmac('sha256', authSecret).update(shared).digest()
    const ikm = createHmac('sha256', prkKey).update(Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub, Buffer.from([1])])).digest()
    const prk = createHmac('sha256', salt).update(ikm).digest()
    const cek = createHmac('sha256', prk).update(Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).digest().subarray(0, 16)
    const nonce = createHmac('sha256', prk).update(Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).digest().subarray(0, 12)
    const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
    decipher.setAuthTag(bodyCt.subarray(bodyCt.length - 16))
    const decrypted = Buffer.concat([decipher.update(bodyCt.subarray(0, bodyCt.length - 16)), decipher.final()])
    expect(decrypted[decrypted.length - 1]).toBe(0x02)
    expect(decrypted.subarray(0, decrypted.length - 1).toString('utf8')).toBe(plainJson)


    const vapid = getOrCreateVapidKeys(kernel.require<CredentialsVault>('vault'))
    const header = createVapidAuthHeader('https://fcm.googleapis.com/fcm/send/abc', vapid)
    expect(header).toMatch(/^vapid t=/)
    expect(header).toContain(`, k=${vapid.publicKeyBase64Url}`)
  })

  it('answers 400 to a request that it can\'t read', async () => {
    for (const body of ['{not-valid-json', '["array"]']) {
      const res = await get('/api/autonomy/preset', { method: 'POST', body })
      expect([res.status, (await res.json() as { ok: boolean }).ok]).toEqual([400, false])
    }
  })

  it('excludes root shell files from anonymous /app/ static prefix and handles malformed /share/ URIs cleanly', async () => {
    for (const leaked of ['/app/index.html', '/app/sw.js', '/app/manifest.webmanifest']) {
      expect((await fetch(`${http.baseUrl}${leaked}`)).status, leaked).toBe(404)
    }
    const badShare = await fetch(`${http.baseUrl}/share/%E0%A4%A`)
    expect(badShare.status).toBe(403)
    expect(badShare.headers.get('content-type')).toContain('text/html')
  })
})
