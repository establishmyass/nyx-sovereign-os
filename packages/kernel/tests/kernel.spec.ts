import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BaseNyxService,
  CredentialsVault,
  NyxHttpServer,
  NyxKernel,
  SystemPromptRegistry,
  ToolRegistry,
  defineTool,
  verifyHmacOrBearer,
  writeJson,
} from '../src/index.ts'

describe('@nyx-os/kernel', () => {
  it('runs lifecycle, events, and async waterfall middleware in order', async () => {
    const kernel = new NyxKernel()
    const order: string[] = []

    class Dummy extends BaseNyxService {
      constructor() { super('dummy') }
      override start(): void { order.push('start:dummy') }
      override stop(): void { order.push('stop:dummy') }
    }

    await kernel.mount(new Dummy())
    expect(kernel.listServices()).toContain('dummy')

    const seenEvents: string[] = []
    kernel.on<string>('ping', p => { seenEvents.push(p) })
    kernel.emit('ping', 'hello')
    expect(seenEvents).toEqual(['hello'])

    kernel.intercept<string, string>('pipe', async (input, next) => {
      order.push('mw1-in')
      const out = await next(`${input}+1`)
      order.push('mw1-out')
      return `[${out}]`
    })
    const result = await kernel.runWaterfall<string, string>('pipe', 'x', async val => `base:${val}`)
    expect(result).toBe('[base:x+1]')

    await kernel.shutdown()
    expect(order).toEqual(['start:dummy', 'mw1-in', 'mw1-out', 'stop:dummy'])
  })

  it('encrypts secrets with AES-256-GCM and redacts values in tool outputs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nyx-vault-'))
    try {
      const vault = new CredentialsVault({ homeDir: dir, masterKey: 'test-master-key-12345' })
      vault.setSecret('MY_SUPER_API_KEY', 'sk-nyx-secret-9988776655')
      const reloaded = new CredentialsVault({ homeDir: dir, masterKey: 'test-master-key-12345' })
      expect(reloaded.resolve('MY_SUPER_API_KEY')).toBe('sk-nyx-secret-9988776655')
      expect(reloaded.redact('leaked sk-nyx-secret-9988776655 here')).toBe('leaked [REDACTED] here')

      const kernel = new NyxKernel()
      kernel.provide('vault', reloaded)
      const tools = new ToolRegistry(kernel)
      tools.register(defineTool({
        name: 'echo_secret',
        description: 'Echoes text',
        parameters: { text: { type: 'string', required: true } },
        execute: args => String(args.text),
      }))
      const out = await tools.invoke('echo_secret', { text: 'token=sk-nyx-secret-9988776655' }, { sessionId: 's1', actor: 'test' })
      expect(out.ok).toBe(true)
      expect(out.output).toBe('token=[REDACTED]')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('renders literal {{secret:ENV_VAR}} safely in SystemPromptRegistry', () => {
    const prompts = new SystemPromptRegistry()
    prompts.registerSection({ name: 'id', order: 0, render: () => 'Use {{secret:ENV_VAR_NAME}} only.' })
    prompts.registerContext({ name: 'ctx', order: 1, render: () => 'Title: {{weird}}' })
    const assembled = prompts.assemble()
    expect(assembled.systemPrompt).toBe('Use {{secret:ENV_VAR_NAME}} only.')
    expect(assembled.runtimeContext).toBe('Title: {{weird}}')
  })

  it('enforces auth token/cookie and verifies HMAC-SHA256 on HTTP server', async () => {
    const http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'tok-abc' })
    http.register({
      kind: 'exact',
      path: '/secret',
      auth: 'required',
      handler: (_req, res) => { writeJson(res, 200, { ok: true }) },
    })
    await http.listen()
    try {
      expect((await fetch(`${http.baseUrl}/secret`)).status).toBe(401)
      const okRes = await fetch(`${http.baseUrl}/secret?token=tok-abc`)
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get('set-cookie')).toContain('nyx_session=')

      const body = Buffer.from('{"hi":1}')
      const sig = 'sha256=' + createHmac('sha256', 'hook-secret').update(body).digest('hex')
      expect(verifyHmacOrBearer('hook-secret', body, sig, undefined)).toBe(true)
      expect(verifyHmacOrBearer('hook-secret', body, 'sha256=bad', undefined)).toBe(false)
      expect(verifyHmacOrBearer('hook-secret', body, undefined, 'Bearer hook-secret')).toBe(true)
    } finally {
      await http.close()
    }
  })
})
