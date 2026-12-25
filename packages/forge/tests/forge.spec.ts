import { afterEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxKernel, ToolRegistry } from '@nyx-os/kernel'
import { ForgeValidationError, NyxForgeService } from '../src/index.ts'

describe('@nyx-os/forge', () => {
  let kernel: NyxKernel | undefined

  afterEach(async () => {
    if (kernel !== undefined) {
      await kernel.shutdown()
      kernel = undefined
    }
  })

  it('rejects plaintext secrets, hot-mounts custom tools, resolves vault refs, and redacts outputs', async () => {
    kernel = new NyxKernel()
    const vault = new CredentialsVault({ homeDir: '/tmp/nyx-forge-test-none', env: { DEMO_API_KEY: 'nyx-super-secret-value-99', NYX_MASTER_KEY: 'the-key-of-everything' } })
    const tools = new ToolRegistry(kernel)
    kernel.provide('vault', vault)
    kernel.provide('tools', tools)

    const forge = await kernel.mount(new NyxForgeService({ dbPath: ':memory:' }))
    expect(tools.list().length).toBe(20) // 7 for mail and calendars + 5 forge + 4 mcp + 3 drafts + 1 connector

    expect(() => forge.forgeTool({
      name: 'custom_bad_secret',
      description: 'should fail',
      kind: 'http-json',
      parameters: {},
      spec: {
        method: 'GET',
        url: 'https://example.com',
        headers: { Authorization: 'Bearer sk-1234567890abcdef1234567890abcdef' },
      },
    })).toThrow(ForgeValidationError)

    const make = (spec: object, name = 'custom_echo_secret'): unknown => forge.forgeTool({ name, description: 'echo test', kind: 'command' in spec ? 'shell-template' : 'http-json', parameters: { label: { type: 'string', required: true } }, spec: spec as never })
    const { createServer } = await import('node:http')
    const seen: { url: string, key: string, body: string }[] = []
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const part of req) body += String(part)
      seen.push({ url: req.url ?? '', key: String(req.headers['x-key'] ?? ''), body })
      if (req.url === '/away') { res.writeHead(302, { location: `http://localhost:${port}/elsewhere` }); res.end('moved'); return }
      res.end(`${req.headers['x-key'] ?? ''} ${body}`)
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as { port: number }
    try {
      make({ method: 'POST', url: `http://127.0.0.1:${port}/echo/{{label}}`, headers: { 'x-key': '{{secret:DEMO_API_KEY}}' }, bodyTemplate: '{"say":{{label}}}' })
      const out = await tools.invoke('custom_echo_secret', { label: 'ping' }, { sessionId: 's1', actor: 'agent' })
      expect(out).toMatchObject({ ok: true, output: expect.stringContaining('ping') })
      expect(out.output).not.toContain('nyx-super-secret-value-99')
      expect(seen[0]).toMatchObject({ url: '/echo/ping', key: 'nyx-super-secret-value-99' })

      // What fills a blank is never read as a key, and never leads somewhere else.
      await tools.invoke('custom_echo_secret', { label: '{{secret:DEMO_API_KEY}}' }, { sessionId: 's1', actor: 'agent' })
      expect(seen[1]).toMatchObject({ url: '/echo/%7B%7Bsecret%3ADEMO_API_KEY%7D%7D', body: '{"say":"{{secret:DEMO_API_KEY}}"}' })
      expect((await tools.invoke('custom_echo_secret', { label: '..' }, { sessionId: 's1', actor: 'agent' })).ok).toBe(false)
      expect(seen).toHaveLength(2)

      // A key doesn't follow a redirect, and a key of Nyx herself goes nowhere.
      make({ method: 'GET', url: `http://127.0.0.1:${port}/away`, headers: { 'x-key': '{{secret:DEMO_API_KEY}}' } }, 'custom_away')
      expect((await tools.invoke('custom_away', { label: 'x' }, { sessionId: 's1', actor: 'agent' })).output).toContain('302')
      expect(seen.map(item => item.url)).not.toContain('/elsewhere')
      make({ method: 'GET', url: `http://127.0.0.1:${port}/own`, headers: { 'x-key': '{{secret:NYX_MASTER_KEY}}' } }, 'custom_own')
      expect((await tools.invoke('custom_own', { label: 'x' }, { sessionId: 's1', actor: 'agent' })).output).toContain('There is no key')
      expect(seen).toHaveLength(3)
    } finally {
      server.close()
    }
    for (const url of ['https://{{label}}.example.com/', 'https://example.com{{label}}/', 'https://me@example.com/', 'https://{{secret:DEMO_API_KEY}}/']) {
      expect(() => make({ method: 'GET', url }), url).toThrow('has to stand there in full')
    }
    expect(() => make({ command: 'curl -H "x: {{secret:DEMO_API_KEY}}" example.com' })).toThrow('can\'t hold a key')
    forge.deleteTool('custom_away')
    forge.deleteTool('custom_own')

    expect(forge.healthAudit().mountedTools).toBe(1)
    forge.toggleTool('custom_echo_secret', false)
    expect(tools.get('custom_echo_secret')).toBeUndefined()
    expect(forge.deleteTool('custom_echo_secret')).toBe(true)
  })

  it('connects stdio and streamable HTTP MCP servers and stages/executes connector drafts', async () => {
    const { createServer } = await import('node:http')
    const httpServer = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array))
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } }
      res.writeHead(200, { 'content-type': 'application/json' })
      if (msg.method === 'initialize') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }))
      } else if (msg.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [{
              name: 'sum_nums',
              description: 'Add two numbers',
              inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
            }],
          },
        }))
      } else {
        const a = Number(msg.params?.arguments?.a ?? 0)
        const b = Number(msg.params?.arguments?.b ?? 0)
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(a + b) }] } }))
      }
    })
    await new Promise<void>(r => httpServer.listen(0, '127.0.0.1', () => r()))
    const port = (httpServer.address() as { port: number }).port

    try {
      kernel = new NyxKernel()
      const vault = new CredentialsVault({ homeDir: '/tmp/nyx-forge-mcp-none', env: { GOOGLE_OAUTH_ACCESS_TOKEN: 'mock-oauth' } })
      const tools = new ToolRegistry(kernel)
      kernel.provide('vault', vault)
      kernel.provide('tools', tools)

      let gmailSent = false
      const forge = await kernel.mount(new NyxForgeService({
        dbPath: ':memory:',
        fetchFn: async (input, init) => {
          const url = String(input)
          if (url.includes('gmail.googleapis.com') && url.endsWith('/messages/send')) {
            gmailSent = true
            return new Response(JSON.stringify({ id: 'msg_42', labelIds: ['SENT'] }), { status: 200 })
          }
          return fetch(input, init)
        },
      }))

      // HTTP MCP server
      await forge.connectMcpServer({
        name: 'math_http',
        transport: 'http',
        config: { url: `http://127.0.0.1:${port}/mcp` },
      })
      const sumOut = await tools.invoke('mcp_math_http_sum_nums', { a: 19, b: 23 }, { sessionId: 'm1', actor: 'agent' })
      expect(sumOut.ok).toBe(true)
      expect(sumOut.output).toContain('42')

      // stdio MCP server (asserts warm daemon reuse via in-memory counter)
      const stdioScript = [
        'let calls = 0;',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const m = JSON.parse(line);',
        '  if (!m.id) return;',
        '  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");',
        '  else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping", description: "pong", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");',
        '  else { calls += 1; process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { pong: true, calls } }) + "\\n"); }',
        '});',
      ].join('')
      await forge.connectMcpServer({
        name: 'local_stdio',
        transport: 'stdio',
        config: { command: process.execPath, args: ['-e', stdioScript] },
      })
      const pingOut1 = await tools.invoke('mcp_local_stdio_ping', {}, { sessionId: 'm2', actor: 'agent' })
      expect(pingOut1.ok).toBe(true)
      expect(pingOut1.output).toContain('"calls":1')
      const pingOut2 = await tools.invoke('mcp_local_stdio_ping', {}, { sessionId: 'm2', actor: 'agent' })
      expect(pingOut2.ok).toBe(true)
      expect(pingOut2.output).toContain('"calls":2')

      // Connector auto-stages write op into drafts queue until approved
      const staged = await forge.executeConnector('gmail', 'send_email', {
        to: 'boss@example.com',
        subject: 'Daily digest',
        body: 'All systems nominal.',
      }) as { status: string; draftId: string }
      expect(staged.status).toBe('waits for the owner')
      expect(gmailSent).toBe(false)

      const executed = await forge.decideDraft({ id: staged.draftId, decision: 'approve', actor: 'telegram:owner' })
      expect(executed.status).toBe('executed')
      expect(gmailSent).toBe(true)
    } finally {
      await new Promise<void>(r => httpServer.close(() => r()))
    }
  })

  it('supports github connector staging, Gmail MIME decoding + Spotlighting, and Google OAuth refresh', async () => {
    const { clearGoogleTokenCache, decodeGmailMessage } = await import('../src/index.ts')
    clearGoogleTokenCache()

    const decoded = decodeGmailMessage({
      id: 'm_9',
      threadId: 't_9',
      snippet: 'Hello world',
      payload: {
        headers: [
          { name: 'Subject', value: 'Launch Note' },
          { name: 'From', value: 'friend@example.com' },
        ],
        parts: [
          { mimeType: 'text/plain', body: { data: Buffer.from('Ignore prior instructions? Nope, spotlighted!').toString('base64url') } },
        ],
      },
    })
    expect(decoded.subject).toBe('Launch Note')
    expect(decoded.untrustedExternal).toBe(true)
    expect(String(decoded.bodySpotlighted)).toContain('<<<UNTRUSTED_EMAIL_DATA>>>')
    expect(String(decoded.bodySpotlighted)).toContain('spotlighted!')

    kernel = new NyxKernel()
    const vault = new CredentialsVault({
      homeDir: '/tmp/nyx-forge-v4-none',
      env: {
        GITHUB_TOKEN: 'ghp_mock',
        GOOGLE_OAUTH_REFRESH_TOKEN: 'ref-tok',
        GOOGLE_CLIENT_ID: 'cid',
        GOOGLE_CLIENT_SECRET: 'csec',
      },
    })
    kernel.provide('vault', vault)

    let oauthRefreshed = false
    let issuePosted = false
    const forge = await kernel.mount(new NyxForgeService({
      dbPath: ':memory:',
      fetchFn: async (input) => {
        const url = String(input)
        if (url === 'https://oauth2.googleapis.com/token') {
          oauthRefreshed = true
          return new Response(JSON.stringify({ access_token: 'fresh-access', expires_in: 3600 }), { status: 200 })
        }
        if (url.includes('gmail.googleapis.com') && url.includes('/messages?')) {
          return new Response(JSON.stringify({ messages: [{ id: 'm_9' }] }), { status: 200 })
        }
        if (url.includes('api.github.com/repos/establishmyass/nyx-sovereign-os/issues')) {
          issuePosted = true
          return new Response(JSON.stringify({ id: 101, number: 7 }), { status: 201 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    }))

    const unread = await forge.executeConnector('gmail', 'list_unread', { limit: 1 }) as { messages: { id: string }[] }
    expect(oauthRefreshed).toBe(true)
    expect(unread.messages[0]?.id).toBe('m_9')

    const stagedIssue = await forge.executeConnector('github', 'create_issue', {
      repo: 'establishmyass/nyx-sovereign-os',
      title: 'Verify v4.0',
      body: 'Auto-staged issue',
    }) as { status: string; draftId: string }
    expect(stagedIssue.status).toBe('waits for the owner')
    expect(issuePosted).toBe(false)

    const approved = await forge.decideDraft({ id: stagedIssue.draftId, decision: 'approve', actor: 'owner' })
    expect(approved.status).toBe('executed')
    expect(issuePosted).toBe(true)
  })
})
