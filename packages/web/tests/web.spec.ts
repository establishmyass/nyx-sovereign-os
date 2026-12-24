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
    expect(healthJson.version).toBe('4.0.0')

    const unauth = await fetch(`${http.baseUrl}/`)
    expect(unauth.status).toBe(401)

    const authed = await fetch(`${http.baseUrl}/?token=web-secret-99`)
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
})
