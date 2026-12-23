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

  it('serves anonymous healthcheck, enforces token cookie auth, updates role matrix, and streams SSE chat', async () => {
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
    await kernel.mount(new NyxAgentService({ dbPath: ':memory:', schedulerIntervalMs: 0 }))
    await kernel.mount(new NyxWebService({}))
    await http.listen()

    const health = await fetch(`${http.baseUrl}/api/health`)
    expect(health.status).toBe(200)
    expect((await health.json() as { ok: boolean; name: string }).name).toBe('Nyx OS')

    const unauth = await fetch(`${http.baseUrl}/`)
    expect(unauth.status).toBe(401)

    const authed = await fetch(`${http.baseUrl}/?token=web-secret-99`)
    expect(authed.status).toBe(200)
    const html = await authed.text()
    expect(html).toContain('Nyx Chat')
    expect(html).toContain('Skydive Live')
    expect(html).toContain('Declarative Model Role Matrix')
    const cookie = authed.headers.get('set-cookie') ?? ''
    expect(cookie).toContain('nyx_session=')

    const sovRes = await fetch(`${http.baseUrl}/sovereign`, {
      headers: { authorization: 'Bearer web-secret-99' },
    })
    expect(sovRes.status).toBe(200)

    const actionRes = await fetch(`${http.baseUrl}/api/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer web-secret-99' },
      body: JSON.stringify({
        action: 'router.setRole',
        payload: { role: 'coder', primaryRoute: 'google/gemini-4-carbon', priority: 'latency' },
      }),
    })
    expect(actionRes.status).toBe(200)
    const actionJson = await actionRes.json() as { ok: boolean; result: { primaryRoute: string } }
    expect(actionJson.result.primaryRoute).toBe('google/gemini-4-carbon')

    const sseRes = await fetch(`${http.baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer web-secret-99' },
      body: JSON.stringify({ message: 'hi nyx', role: 'coordinator' }),
    })
    expect(sseRes.status).toBe(200)
    const sseText = await sseRes.text()
    expect(sseText).toContain('event: session')
    expect(sseText).toContain('event: text-delta')
    expect(sseText).toContain('Hello from Nyx Web!')
    expect(sseText).toContain('event: done')
  })
})
