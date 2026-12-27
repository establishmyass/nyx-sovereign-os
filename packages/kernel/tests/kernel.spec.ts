import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  helperOfChat,
  isOwnerActor,
  verifyHmacOrBearer,
  writeJson,
} from '../src/index.ts'

describe('@nyx-os/kernel', () => {
  it('knows the owner on every chat app that lets only their own accounts in', () => {
    expect(['owner', 'web-app:me', 'telegram:1', 'whatsapp:1', 'slack:U1', 'discord:1', 'feishu:ou_1', 'qq:1', 'sms:+1555'].filter(actor => !isOwnerActor(actor))).toEqual([])
    expect(['scheduler', 'goal', 'subagent', 'teammate:scout', 'mail:1'].filter(isOwnerActor)).toEqual([])
  })

  it('knows whose chat it is, also for whoever works for a helper there', () => {
    const chats = {
      'app-with-scout--k3x': 'scout', 'app-with-my-scout--k3x:sub:0a1b2c3d': 'my-scout', 'app-1:sub:editor:0a1b2c3d': 'editor', 'app-with-scout--k3x:sub:editor:0a1b2c3d': 'editor',
      'app-1:sub:editor:0a1b2c3d:sub:4e5f6a7b': 'editor', 'tm:editor:0a1b2c3d': 'editor', 'app-1': undefined, 'app-1:sub:0a1b2c3d': undefined, 'app-1:sub:0a1b2c3d:sub:4e5f6a7b': undefined, 'tg:42': undefined,
    }
    expect(Object.fromEntries(Object.keys(chats).map(id => [id, helperOfChat(id)]))).toEqual(chats)
  })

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

  it('hides the key of its own file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nyx-vault-key-'))
    try {
      const vault = new CredentialsVault({ homeDir: dir })
      expect(vault.redact(`leaked=${readFileSync(join(dir, '.master.key'), 'utf8').trim()}`)).toBe('leaked=[REDACTED]')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('auto-discovers <homeDir>/.env and reports secret sources without leaking values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nyx-vault-env-'))
    try {
      writeFileSync(join(dir, '.env'), 'FROM_ENV_FILE=env-secret-12345\n', 'utf8')
      const vault = new CredentialsVault({
        homeDir: dir,
        masterKey: 'env-test-master-key',
        env: { FROM_PROC_ENV: 'proc-secret-99999' },
      })
      vault.setSecret('FROM_VAULT', 'vault-secret-88888')
      const status = vault.listSecretStatus(['FROM_VAULT', 'FROM_ENV_FILE', 'FROM_PROC_ENV', 'MISSING_KEY'])
      expect(status).toEqual([
        { key: 'FROM_VAULT', configured: true, source: 'vault' },
        { key: 'FROM_ENV_FILE', configured: true, source: 'env-file' },
        { key: 'FROM_PROC_ENV', configured: true, source: 'process-env' },
        { key: 'MISSING_KEY', configured: false, source: 'missing' },
      ])
      expect(JSON.stringify(status)).not.toContain('secret-')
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

  it('enforces auth token/cookie, security headers, brute-force 429 shield, and HMAC-SHA256 on HTTP server', async () => {
    const http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'tok-abc', maxFailedAuthPerMinute: 2 })
    http.register({
      kind: 'exact',
      path: '/secret',
      auth: 'required',
      handler: (_req, res) => { writeJson(res, 200, { ok: true }) },
    })
    await http.listen()
    try {
      const fail1 = await fetch(`${http.baseUrl}/secret`)
      expect(fail1.status).toBe(401)
      expect(fail1.headers.get('x-content-type-options')).toBe('nosniff')
      expect((await fetch(`${http.baseUrl}/secret`)).status).toBe(401)
      const throttled = await fetch(`${http.baseUrl}/secret`)
      expect(throttled.status).toBe(429)
      expect(throttled.headers.get('retry-after')).toBe('60')

      const body = Buffer.from('{"hi":1}')
      const sig = 'sha256=' + createHmac('sha256', 'hook-secret').update(body).digest('hex')
      expect(verifyHmacOrBearer('hook-secret', body, sig, undefined)).toBe(true)
      expect(verifyHmacOrBearer('hook-secret', body, 'sha256=bad', undefined)).toBe(false)
      expect(verifyHmacOrBearer('hook-secret', body, undefined, 'Bearer hook-secret')).toBe(true)
    } finally {
      await http.close()
    }
    const http2 = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'tok-abc' })
    http2.register({
      kind: 'exact',
      path: '/secret',
      auth: 'required',
      handler: (_req, res) => { writeJson(res, 200, { ok: true }) },
    })
    await http2.listen()
    try {
      const okRes = await fetch(`${http2.baseUrl}/secret?token=tok-abc`)
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get('set-cookie')).toContain('nyx_session=')
    } finally {
      await http2.close()
    }
  })
})
