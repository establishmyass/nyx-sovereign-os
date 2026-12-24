import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { NyxAgentService } from '@nyx-os/agent'
import { NyxHttpServer, NyxKernel, SystemPromptRegistry, ToolRegistry } from '@nyx-os/kernel'
import { NyxLlmService } from '@nyx-os/llm'
import { NyxMemoryService } from '@nyx-os/memory'
import { NyxRouterService } from '@nyx-os/router'
import { NyxSentinelService } from '@nyx-os/sentinel'
import { NyxSkydiveService } from '@nyx-os/skydive'
import { NyxWebService } from '../src/index.ts'

describe('@nyx-os/web', () => {
  let kernel: NyxKernel | undefined
  let http: NyxHttpServer | undefined
  let tempWs: string | undefined

  afterEach(async () => {
    if (kernel !== undefined) {
      await kernel.shutdown()
      kernel = undefined
    }
    if (http !== undefined) {
      await http.close()
      http = undefined
    }
    if (tempWs !== undefined) {
      rmSync(tempWs, { recursive: true, force: true })
      tempWs = undefined
    }
  })

  it('serves anonymous healthcheck, enforces token cookie auth, updates role matrix, and streams SSE chat', async () => {
    tempWs = mkdtempSync(join(tmpdir(), 'nyx-web-ws-'))
    kernel = new NyxKernel()
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'web-secret-99' })
    const prompts = new SystemPromptRegistry()
    const tools = new ToolRegistry(kernel)
    kernel.provide('http', http)
    kernel.provide('prompts', prompts)
    kernel.provide('tools', tools)

    const llm = await kernel.mount(new NyxLlmService())
    llm.setDriver('anthropic', async function* () {
      yield { type: 'thinking-delta', delta: 'reasoning...' }
      yield { type: 'text-delta', delta: 'Hello from Nyx Web!' }
      yield { type: 'done', stopReason: 'end_turn', routeUsed: 'anthropic/claude-opus-5-5' }
    })

    await kernel.mount(new NyxMemoryService({ path: ':memory:' }))
    await kernel.mount(new NyxSentinelService({ auditDbPath: ':memory:' }))
    await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
    await kernel.mount(new NyxSkydiveService({}))
    await kernel.mount(new NyxAgentService({ dbPath: ':memory:', workspaceRoot: tempWs, schedulerIntervalMs: 0 }))
    await kernel.mount(new NyxWebService({}))
    await http.listen()

    const health = await fetch(`${http.baseUrl}/api/health`)
    expect(health.status).toBe(200)
    const healthJson = await health.json() as { ok: boolean; name: string; version: string }
    expect(healthJson.name).toBe('Nyx OS')
    expect(healthJson.version).toBe('4.1.0')

    const unauth = await fetch(`${http.baseUrl}/`)
    expect(unauth.status).toBe(401)

    const authed = await fetch(`${http.baseUrl}/cockpit?token=web-secret-99`)
    expect(authed.status).toBe(200)
    const html = await authed.text()
    expect(html).toContain('Nyx Chat')
    expect(html).toContain('Skydive Live')
    expect(html).toContain('Models &amp; Providers')
    expect(html).toContain('model-picker-modal')
    expect(html).toContain('avatar-studio-modal')
    expect(html).toContain('quick-bot-modal')
    expect(html).toContain('chat-computer-drawer')
    expect(html).toContain('cmd-palette-modal')
    expect(html).toContain('artifact-preview-modal')
    expect(html).toContain('Declarative Model Role Matrix')
    expect(html).toContain('Studio &amp; Team')
    expect(html).toContain('MCP Server Hub')
    expect(html).toContain('Encrypted Credentials Vault')
    const cookie = authed.headers.get('set-cookie') ?? ''
    expect(cookie).toContain('nyx_session=')

    const ovRes = await fetch(`${http.baseUrl}/api/overview`, {
      headers: { authorization: 'Bearer web-secret-99' },
    })
    expect(ovRes.status).toBe(200)
    const ovJson = await ovRes.json() as { modelCatalog: unknown[]; routingProfiles: { id: string }[]; botAvatars: { botId: string; shape: string }[] }
    expect(ovJson.modelCatalog.length).toBe(29)
    expect(ovJson.routingProfiles.some(p => p.id === 'magpie-pool')).toBe(true)
    expect(ovJson.botAvatars.length).toBeGreaterThanOrEqual(1)
    expect(ovJson.botAvatars[0]?.botId).toBe('primary')

    const avRes = await fetch(`${http.baseUrl}/api/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer web-secret-99' },
      body: JSON.stringify({
        action: 'avatar.update',
        payload: { botId: 'primary', shape: 'pebble', color: 'sakura', expression: 'happy', accessory: 'halo', label: '樱花搭档' },
      }),
    })
    expect(avRes.status).toBe(200)
    const avJson = await avRes.json() as { ok: boolean; result: { shape: string; color: string } }
    expect(avJson.result.shape).toBe('pebble')
    expect(avJson.result.color).toBe('sakura')

    const applyRes = await fetch(`${http.baseUrl}/api/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer web-secret-99' },
      body: JSON.stringify({ action: 'router.applyProfile', payload: { profileId: 'deepseek-sovereign' } }),
    })
    expect(applyRes.status).toBe(200)

    const sovRes = await fetch(`${http.baseUrl}/sovereign`, {
      headers: { authorization: 'Bearer web-secret-99' },
    })
    expect(sovRes.status).toBe(200)

    const actionRes = await fetch(`${http.baseUrl}/api/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer web-secret-99' },
      body: JSON.stringify({
        action: 'router.setRole',
        payload: { role: 'coder', primaryRoute: 'google/gemini-4-neon', priority: 'latency' },
      }),
    })
    expect(actionRes.status).toBe(200)
    const actionJson = await actionRes.json() as { ok: boolean; result: { primaryRoute: string } }
    expect(actionJson.result.primaryRoute).toBe('google/gemini-4-neon')

    const sseRes = await fetch(`${http.baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer web-secret-99' },
      body: JSON.stringify({ message: 'hi nyx zenith_token_42', role: 'coordinator' }),
    })
    expect(sseRes.status).toBe(200)
    const sseText = await sseRes.text()
    expect(sseText).toContain('event: session')
    expect(sseText).toContain('event: text-delta')
    expect(sseText).toContain('Hello from Nyx Web!')
    expect(sseText).toContain('event: done')

    const searchRes = await fetch(`${http.baseUrl}/api/sessions/search?q=zenith_token_42`, {
      headers: { authorization: 'Bearer web-secret-99' },
    })
    expect(searchRes.status).toBe(200)
    const searchJson = await searchRes.json() as { ok: boolean; hits: { snippet: string }[] }
    expect(searchJson.ok).toBe(true)
    expect(searchJson.hits.length).toBeGreaterThanOrEqual(1)

    const agent = kernel.require<NyxAgentService>('agent')
    const art = agent.publishArtifact({ title: 'HTML Test', kind: 'html-dashboard', content: '<h1>Hello</h1>' })
    const shareRes = await fetch(`${http.baseUrl}${art.sharePath}`)
    expect(shareRes.status).toBe(200)
    const csp = shareRes.headers.get('content-security-policy') ?? ''
    expect(csp).toContain('sandbox allow-scripts')
    expect(csp).not.toContain('allow-same-origin')
  })

  it('supports write-only vault.set without echoing plaintext secret values', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { CredentialsVault } = await import('@nyx-os/kernel')
    const dir = mkdtempSync(join(tmpdir(), 'nyx-web-vault-'))
    try {
      kernel = new NyxKernel()
      const vault = new CredentialsVault({ homeDir: dir, masterKey: 'web-vault-master' })
      http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'web-vault-tok' })
      kernel.provide('vault', vault)
      kernel.provide('http', http)
      await kernel.mount(new NyxWebService({}))
      await http.listen()

      const setRes = await fetch(`${http.baseUrl}/api/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer web-vault-tok' },
        body: JSON.stringify({ action: 'vault.set', payload: { key: 'DEMO_WEB_KEY', value: 'ultra-secret-998877' } }),
      })
      expect(setRes.status).toBe(200)
      const bodyText = await setRes.text()
      expect(bodyText).not.toContain('ultra-secret-998877')
      expect(vault.resolve('DEMO_WEB_KEY')).toBe('ultra-secret-998877')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports RFC 8291 Web Push aes128gcm, TTS browser fallback, kb.ingest, bot.importBundle, and live SSE approval unblock', async () => {
    const { createDecipheriv, createECDH, createHmac, randomBytes } = await import('node:crypto')
    const { deflateRawSync } = await import('node:zlib')
    const { CredentialsVault } = await import('@nyx-os/kernel')
    const { createVapidAuthHeader, encryptWebPushPayload, getOrCreateVapidKeys } = await import('../src/index.ts')

    // 1. RFC 8291 round-trip decryption verification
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

    const dir = mkdtempSync(join(tmpdir(), 'nyx-v41-web-'))
    try {
      const vault = new CredentialsVault({ homeDir: dir, masterKey: 'v41-web-master' })
      const vapid = getOrCreateVapidKeys(vault)
      const authHeader = createVapidAuthHeader('https://fcm.googleapis.com/fcm/send/abc', vapid)
      expect(authHeader.startsWith('vapid t=')).toBe(true)
      expect(authHeader).toContain(`, k=${vapid.publicKeyBase64Url}`)

      kernel = new NyxKernel()
      http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'v41-tok' })
      const tools = new ToolRegistry(kernel)
      const prompts = new SystemPromptRegistry()
      kernel.provide('vault', vault)
      kernel.provide('http', http)
      kernel.provide('tools', tools)
      kernel.provide('prompts', prompts)

      let llmCall = 0
      const llm = await kernel.mount(new NyxLlmService())
      llm.setDriver('anthropic', async function* () {
        llmCall += 1
        if (llmCall === 1) {
          yield {
            type: 'tool-call',
            call: { id: 'tc-ask-1', name: 'bash_exec', arguments: { command: 'echo ok' } },
          }
          yield { type: 'done', stopReason: 'tool_use', routeUsed: 'anthropic/claude-opus-5-5' }
          return
        }
        yield { type: 'text-delta', delta: 'Approved and resumed!' }
        yield { type: 'done', stopReason: 'end_turn', routeUsed: 'anthropic/claude-opus-5-5' }
      })

      const memory = await kernel.mount(new NyxMemoryService({ path: ':memory:' }))
      await kernel.mount(new NyxSentinelService({
        auditDbPath: ':memory:',
        blockOnAsk: true,
        rules: [{ toolPattern: '^bash_exec$', action: 'ask', reason: 'Confirm shell exec' }],
      }))
      await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
      await kernel.mount(new NyxSkydiveService({}))
      await kernel.mount(new NyxAgentService({ dbPath: ':memory:', workspaceRoot: dir, schedulerIntervalMs: 0 }))
      await kernel.mount(new NyxWebService({}))
      await http.listen()

      const htmlRes = await fetch(`${http.baseUrl}/cockpit?token=v41-tok`)
      const html = await htmlRes.text()
      expect(html).toContain('tab-marketplace')
      expect(html).toContain('oauth-login-modal')
      expect(html).toContain('push-toggle-btn')
      expect(html).toContain('chat-call-btn')

      // 2. TTS unconfigured graceful browser-speech fallback
      const ttsRes = await fetch(`${http.baseUrl}/api/voice/tts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer v41-tok' },
        body: JSON.stringify({ text: 'hello voice' }),
      })
      expect(ttsRes.status).toBe(200)
      const ttsJson = await ttsRes.json() as { ok: boolean; fallback?: string }
      expect(ttsJson.ok).toBe(false)
      expect(ttsJson.fallback).toBe('browser-speech')

      // 3. kb.ingest on deflated DOCX base64
      const nameBuf = Buffer.from('word/document.xml', 'utf8')
      const xmlBuf = Buffer.from('<w:document><w:p><w:r><w:t>Quarterly OKR Target 99%</w:t></w:r></w:p></w:document>', 'utf8')
      const comp = deflateRawSync(xmlBuf)
      const lh = Buffer.alloc(30)
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8)
      lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(xmlBuf.length, 22); lh.writeUInt16LE(nameBuf.length, 26)
      const ch = Buffer.alloc(46)
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10)
      ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(xmlBuf.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(0, 42)
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10)
      eocd.writeUInt32LE(ch.length + nameBuf.length, 12); eocd.writeUInt32LE(lh.length + nameBuf.length + comp.length, 16)
      const miniDocx = Buffer.concat([lh, nameBuf, comp, ch, nameBuf, eocd])

      const kbRes = await fetch(`${http.baseUrl}/api/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer v41-tok' },
        body: JSON.stringify({
          action: 'kb.ingest',
          payload: { filename: 'okr.docx', mimeType: 'application/octet-stream', dataBase64: miniDocx.toString('base64') },
        }),
      })
      expect(kbRes.status).toBe(200)
      const kbJson = await kbRes.json() as { result: { chunksStored: number; documentKind: string } }
      expect(kbJson.result.documentKind).toBe('docx')
      expect(kbJson.result.chunksStored).toBeGreaterThanOrEqual(1)
      expect(memory.recall({ query: 'Quarterly OKR Target' }).length).toBeGreaterThanOrEqual(1)

      // 4. bot.importBundle creates teammate + avatar
      const impRes = await fetch(`${http.baseUrl}/api/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer v41-tok' },
        body: JSON.stringify({
          action: 'bot.importBundle',
          payload: {
            bundle: { name: 'Iris', role: 'researcher', personaPrompt: 'Deep dive analyst', avatar: { shape: 'pebble', color: 'obsidian-gold', expression: 'happy', accessory: 'halo' } },
          },
        }),
      })
      expect(impRes.status).toBe(200)
      const impJson = await impRes.json() as { result: { id: string; name: string } }
      expect(impJson.result.name).toBe('Iris')
      expect(memory.listBotAvatars().some(a => a.botId === impJson.result.id && a.shape === 'pebble')).toBe(true)

      // 5. Inline SSE approval-requested unblocks paused handleAskHold turn cleanly
      const sseRes = await fetch(`${http.baseUrl}/api/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer v41-tok' },
        body: JSON.stringify({ sessionId: 'sess-inline-ap', message: 'clean temp', role: 'coder' }),
      })
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const dec = new TextDecoder()
      let fullSse = ''
      let decided = false
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        fullSse += dec.decode(value, { stream: true })
        if (!decided && fullSse.includes('event: approval-requested')) {
          const m = /event: approval-requested\ndata: (\{[^\n]+\})/.exec(fullSse)
          if (m?.[1]) {
            const payload = JSON.parse(m[1]) as { code: string }
            decided = true
            await fetch(`${http.baseUrl}/api/action`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer v41-tok' },
              body: JSON.stringify({ action: 'sentinel.decide', payload: { code: payload.code, decision: 'approve' } }),
            })
          }
        }
      }
      expect(decided).toBe(true)
      expect(fullSse).toContain('event: tool-end')
      expect(fullSse).toContain('Approved and resumed!')
      expect(fullSse).toContain('event: done')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
