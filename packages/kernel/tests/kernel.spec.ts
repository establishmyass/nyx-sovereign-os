import { createCipheriv, createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BaseNyxService,
  CredentialsVault,
  vaultKeyFrom,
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

  it('lends a plugin only its own credentials and keeps legacy references out of the process environment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nyx-tools-'))
    try {
      const vault = new CredentialsVault({ homeDir: dir, env: { OTHER_TOKEN: 'ambient' } })
      for (const key of ['OPENAI_API_KEY', 'TELEGRAM_BOT_TOKEN', 'VAPID_PRIVATE_JWK', 'PLUGIN_A__TOKEN', 'PLUGIN_A_TOKEN', 'PLUGIN_A_SIGN_IN']) {
        vault.setSecret(key, 'one')
        expect(vault.resolveForTool(key, 'b', true)).toBeUndefined()
      }
      expect(vault.resolveForTool('PLUGIN_A__TOKEN', 'a')).toBe('one')
      expect(vault.resolveForTool('PLUGIN_A_TOKEN', 'a')).toBe('one')
      expect(vault.resolveForTool('PLUGIN_A_SIGN_IN', 'a')).toBeUndefined()
      expect(vault.resolveForTool('OTHER_TOKEN', 'a', true)).toBeUndefined()
      vault.setSecret('NOTES_TOKEN', 'stored')
      expect(vault.resolveForTool('NOTES_TOKEN', 'a')).toBeUndefined()
      expect(vault.resolveForTool('NOTES_TOKEN', 'a', true)).toBe('stored')
    } finally { rmSync(dir, { recursive: true, force: true }) }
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

  it('reads v1 and v2 without rewriting them, migrates to v3 on write, and authenticates version and salt', () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'nyx-upgrade-'))
    const masterKey = 'synthetic vault test key'
    const path = join(homeDir, 'vault.enc.json')
    try {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', vaultKeyFrom(masterKey), iv)
      const ciphertext = Buffer.concat([cipher.update('{"OLD":"kept"}'), cipher.final()]).toString('base64')
      const v1 = JSON.stringify({ version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext })
      writeFileSync(path, v1)
      const vault = new CredentialsVault({ homeDir, masterKey })
      expect(vault.resolve('OLD')).toBe('kept')
      expect(readFileSync(path, 'utf8')).toBe(v1)
      vault.setSecret('NEW', 'stored')
      const salt = readFileSync(join(homeDir, '.master.salt'))
      expect(salt).toHaveLength(16)
      const v3 = JSON.parse(readFileSync(path, 'utf8')) as { version: number; salt: string; iv: string; tag: string; ciphertext: string }
      expect(v3.version).toBe(3)
      expect(Buffer.from(v3.salt, 'base64')).toHaveLength(32)
      expect(new CredentialsVault({ homeDir, masterKey }).resolve('OLD')).toBe('kept')
      // Downgrade or salt tampering must fail GCM authentication.
      writeFileSync(path, JSON.stringify({ ...v3, version: 1 }))
      expect(() => new CredentialsVault({ homeDir, masterKey })).toThrow()
      writeFileSync(path, JSON.stringify({ ...v3, salt: randomBytes(32).toString('base64') }))
      expect(() => new CredentialsVault({ homeDir, masterKey })).toThrow()
      writeFileSync(path, JSON.stringify(v3))
      writeFileSync(join(homeDir, '.master.salt'), randomBytes(16))
      expect(() => new CredentialsVault({ homeDir, masterKey })).toThrow()
    } finally { rmSync(homeDir, { recursive: true, force: true }) }
  }, 15000)

  it('never replaces a damaged local key with an unrelated key', () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'nyx-damaged-'))
    const path = join(homeDir, '.master.key')
    try {
      writeFileSync(path, 'truncated')
      expect(() => new CredentialsVault({ homeDir, env: {} })).toThrow('Invalid .master.key')
      expect(readFileSync(path, 'utf8')).toBe('truncated')
    } finally { rmSync(homeDir, { recursive: true, force: true }) }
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
      expect(verifyHmacOrBearer('hook-secret', body, 'sha256=bad', 'Bearer hook-secret')).toBe(false)
      expect(verifyHmacOrBearer('hook-secret', body, '', 'Bearer hook-secret')).toBe(false)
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
