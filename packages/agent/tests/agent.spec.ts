import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { NyxKernel, SystemPromptRegistry, ToolRegistry } from '@nyx-os/kernel'
import { NyxLlmService } from '@nyx-os/llm'
import { NyxRouterService } from '@nyx-os/router'
import { NyxSentinelService } from '@nyx-os/sentinel'
import {
  NyxAgentService,
  assertSafeExternalUrl,
  createCoreWeapons,
  executeBrowserCdpAction,
  repairToolTranscript,
} from '../src/index.ts'

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  }
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(payload.length, 2)
  return Buffer.concat([header, payload])
}

describe('@nyx-os/agent', () => {
  let kernel: NyxKernel | undefined

  afterEach(async () => {
    if (kernel !== undefined) {
      await kernel.shutdown()
      kernel = undefined
    }
  })

  it('runs multi-step ReAct with parallel tools, Sentinel guard, and subagent_delegate', async () => {
    kernel = new NyxKernel()
    const prompts = new SystemPromptRegistry()
    const tools = new ToolRegistry(kernel)
    kernel.provide('prompts', prompts)
    kernel.provide('tools', tools)

    const llm = await kernel.mount(new NyxLlmService())
    await kernel.mount(new NyxSentinelService({ auditDbPath: ':memory:' }))
    await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
    const agent = await kernel.mount(new NyxAgentService({ dbPath: ':memory:', schedulerIntervalMs: 0 }))

    expect(tools.list().some(t => t.name === 'bash_exec')).toBe(true)
    expect(tools.list().some(t => t.name === 'browser_cdp')).toBe(true)
    expect(tools.list().some(t => t.name === 'subagent_delegate')).toBe(true)

    let calls = 0
    llm.setDriver('anthropic', async function* (_ep, req) {
      calls += 1
      if (req.sessionId?.includes(':sub:')) {
        yield { type: 'text-delta', delta: 'sub-done' }
        yield { type: 'done', stopReason: 'end_turn', routeUsed: 'anthropic/claude-sonnet-5-5' }
        return
      }
      if (calls === 1) {
        yield {
          type: 'tool-call',
          call: { id: 'c1', name: 'bash_exec', arguments: { command: 'rm -rf /' } },
        }
        yield {
          type: 'tool-call',
          call: { id: 'c2', name: 'subagent_delegate', arguments: { role: 'coder', task: 'ping' } },
        }
        yield { type: 'done', stopReason: 'tool_use', routeUsed: 'anthropic/claude-opus-5-5' }
        return
      }
      const toolMsgs = req.messages.filter(m => m.role === 'tool').map(m => m.content).join('|')
      yield { type: 'text-delta', delta: toolMsgs.includes('sub-done') ? 'verified-both' : 'missing' }
      yield { type: 'done', stopReason: 'end_turn', routeUsed: 'anthropic/claude-opus-5-5' }
    })

    const res = await agent.chat({ message: 'Run both', role: 'coordinator' })
    expect(res.text).toBe('verified-both')
    expect(res.steps).toBe(2)

    const saved = agent.listMessages(res.sessionId)
    expect(saved.some(m => m.role === 'tool' && m.content.includes('Sentinel blocked'))).toBe(true)
  })

  it('blocks SSRF private/metadata targets', async () => {
    await expect(assertSafeExternalUrl('http://127.0.0.1:8080/secret')).rejects.toThrow(/SSRF/)
    await expect(assertSafeExternalUrl('http://169.254.169.254/latest/meta-data')).rejects.toThrow(/SSRF/)
  })

  it('never takes an option of ssh for the name of a computer', async () => {
    const ssh = createCoreWeapons({ workspaceRoot: tmpdir() } as never).tools.find(tool => tool.name === 'ssh_exec')
    for (const args of [{ host: '-oProxyCommand=touch /tmp/x' }, { host: 'a b' }, { host: 'example.com', user: '-oProxyCommand=x' }, { host: 'x@y' }, { host: '' }]) {
      await expect((async () => ssh?.execute({ command: 'uptime', ...args }, {} as never))(), JSON.stringify(args)).rejects.toThrow('no name of a computer')
    }
  })

  it('speaks CDP over a zero-dep Node 24 WebSocket server', async () => {
    let port = 0
    const server = createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{ id: '1', type: 'page', title: 'Test', url: 'https://example.com', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` }]))
        return
      }
      res.writeHead(404)
      res.end()
    })

    server.on('upgrade', (req, socket) => {
      const key = String(req.headers['sec-websocket-key'] ?? '')
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'))

      let buf = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.length >= 2) {
          const opcode = (buf[0] ?? 0) & 0x0f
          const masked = ((buf[1] ?? 0) & 0x80) !== 0
          let len = (buf[1] ?? 0) & 0x7f
          let offset = 2
          if (len === 126 && buf.length >= 4) { len = buf.readUInt16BE(2); offset = 4 }
          else if (len === 126) return
          const maskLen = masked ? 4 : 0
          if (buf.length < offset + maskLen + len) return
          const mask = buf.subarray(offset, offset + maskLen)
          const raw = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
          if (masked) {
            for (let i = 0; i < raw.length; i += 1) raw[i] = (raw[i] ?? 0) ^ (mask[i % 4] ?? 0)
          }
          buf = buf.subarray(offset + maskLen + len)
          if (opcode === 0x08 || opcode !== 0x01 || raw.length === 0) continue
          const msg = JSON.parse(raw.toString('utf8')) as { id: number; method: string }
          const reply = msg.method === 'Runtime.evaluate'
            ? { id: msg.id, result: { result: { value: JSON.stringify({ title: 'MockPage', url: 'https://example.com', text: 'hello cdp' }) } } }
            : { id: msg.id, result: {} }
          socket.write(encodeWsTextFrame(JSON.stringify(reply)))
        }
      })
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    port = typeof addr === 'object' && addr !== null ? addr.port : 0
    try {
      const snap = await executeBrowserCdpAction({ op: 'snapshot' }, `http://127.0.0.1:${port}`)
      expect(snap.ok).toBe(true)
      expect((snap.snapshot as { title: string }).title).toBe('MockPage')
    } finally {
      server.close()
    }
  })

  it('supports cron/once schedules, Hard Stop, teammates/group chat, SKILL.md diff guard, tool_search, signed artifacts, commerce guard, and sandbox confinement', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { assertSafeFilePath, computeNextCronRunMs } = await import('../src/index.ts')

    const tempRoot = mkdtempSync(join(tmpdir(), 'nyx-agent-v2-'))
    try {
      // Sandbox confinement
      expect(() => assertSafeFilePath('/etc/shadow', tempRoot, 'open')).toThrow(/Sandbox/)
      expect(() => assertSafeFilePath('/tmp/outside.txt', tempRoot, 'workspace')).toThrow(/confinement/)
      expect(() => assertSafeFilePath(join(tempRoot, '.master.key'), tempRoot, 'workspace')).toThrow(/Sandbox/)

      // Timezone cron math
      const base = Date.UTC(2026, 0, 1, 10, 0, 0)
      const next = computeNextCronRunMs('30 10 * * *', 'UTC', base)
      // On the day when the clocks go back, half past one comes twice.
      const first = computeNextCronRunMs('30 1 * * *', 'America/Chicago', Date.parse('2026-11-01T05:00:00Z'))
      expect(new Date(first).toISOString()).toBe('2026-11-01T06:30:00.000Z')
      expect(new Date(computeNextCronRunMs('30 1 * * *', 'America/Chicago', first)).toISOString()).toBe('2026-11-02T07:30:00.000Z')
      expect(new Date(next).toISOString()).toBe('2026-01-01T10:30:00.000Z')

      kernel = new NyxKernel()
      const prompts = new SystemPromptRegistry()
      const tools = new ToolRegistry(kernel)
      kernel.provide('prompts', prompts)
      kernel.provide('tools', tools)

      const llm = await kernel.mount(new NyxLlmService())
      await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
      const agent = await kernel.mount(new NyxAgentService({
        dbPath: ':memory:',
        workspaceRoot: tempRoot,
        schedulerIntervalMs: 0,
        shareSecret: 'test-share-secret',
      }))

      // 23 total agent weapons (11 core + browser_cdp + subagent_delegate + 10 v2.0 weapons)
      expect(tools.list().some(t => t.name === 'teammate_group_chat')).toBe(true)
      expect(tools.list().some(t => t.name === 'skill_crystallize')).toBe(true)
      expect(tools.list().some(t => t.name === 'tool_search')).toBe(true)
      expect(tools.list().some(t => t.name === 'artifact_publish')).toBe(true)
      expect(tools.list().some(t => t.name === 'commerce_checkout_guard')).toBe(true)

      llm.setDriver('anthropic', async function* (_ep, req) {
        if (req.messages.some(m => m.content.includes('slow'))) {
          await new Promise(r => setTimeout(r, 200))
        }
        yield { type: 'text-delta', delta: `ok:${req.sessionId}` }
        yield { type: 'done', stopReason: 'end_turn', routeUsed: 'anthropic/claude-opus-5-5' }
      })
      llm.setDriver('google', async function* (_ep, req) {
        yield { type: 'text-delta', delta: `gem:${req.sessionId}` }
        yield { type: 'done', stopReason: 'end_turn', routeUsed: 'google/gemini-4-carbon' }
      })
      llm.setDriver('openai', async function* (_ep, req) {
        yield { type: 'text-delta', delta: `oai:${req.sessionId}` }
        yield { type: 'done', stopReason: 'end_turn', routeUsed: 'openai/gpt-6.3' }
      })
      llm.setDriver('deepseek', async function* (_ep, req) {
        yield { type: 'text-delta', delta: `ds:${req.sessionId}` }
        yield { type: 'done', stopReason: 'end_turn', routeUsed: 'deepseek/deepseek-flash' }
      })

      // Teammates + handoff + allowlist + hop ceiling + group chat
      const researcher = agent.upsertTeammate({
        name: 'Scout',
        role: 'researcher',
        personaPrompt: 'Find facts',
        handoffTargets: ['scribe'],
      })
      const writer = agent.upsertTeammate({
        name: 'Scribe',
        role: 'coder',
        personaPrompt: 'Draft output',
      })
      const handoffOk = await agent.handoffToTeammate({
        fromTeammateId: researcher.id,
        toTeammateId: writer.id,
        task: 'Write summary',
        hop: 1,
      })
      expect(handoffOk.ok).toBe(true)
      await expect(agent.handoffToTeammate({
        toTeammateId: writer.id,
        task: 'Loop',
        hop: 5,
      })).rejects.toThrow(/hop ceiling/)

      const group = await agent.runTeammateGroupChat({
        teammateIds: [researcher.id, writer.id],
        topic: 'Launch plan',
        rounds: 1,
      })
      expect(group.transcript).toHaveLength(2)

      // SKILL.md crystallization + non-owner diff guard
      const saved = agent.crystallizeSkill({
        name: 'Weekly Brief',
        description: 'Summarize priorities',
        triggers: ['weekly brief'],
        stepsMarkdown: '1. Gather notes\n2. Draft summary',
        actor: 'owner',
      })
      expect(saved.status).toBe('saved')
      const staged = agent.crystallizeSkill({
        name: 'Weekly Brief',
        description: 'Modified',
        triggers: ['weekly brief'],
        stepsMarkdown: '1. Updated step',
        actor: 'agent',
      })
      expect(staged.status).toBe('diff-pending')
      if (staged.status === 'diff-pending') {
        const approved = agent.decideSkillDiff(staged.diff.id, 'approve')
        expect(approved?.status).toBe('approved')
      }

      // Dynamic tool_search
      const ts = await tools.invoke('tool_search', { query: 'artifact publish', limit: 3 }, { sessionId: 's_ts', actor: 'agent' })
      expect(ts.ok).toBe(true)
      expect(ts.output).toContain('artifact_publish')

      // Signed Artifact Studio deliverable
      const art = agent.publishArtifact({
        title: 'KPI Board',
        kind: 'html-dashboard',
        content: '<h1>KPI</h1>',
        ttlHours: 2,
      })
      const validRead = agent.verifyAndReadSharedArtifact(art.record.id, art.expiresAt, art.signature)
      expect(validRead.ok).toBe(true)
      const tampered = agent.verifyAndReadSharedArtifact(art.record.id, art.expiresAt, 'deadbeef')
      expect(tampered.ok).toBe(false)

      // Commerce Checkout Guard
      const okOrder = await tools.invoke('commerce_checkout_guard', {
        merchant: 'Bookshop',
        itemSummary: 'Technical manual',
        amountUsd: 35,
      }, { sessionId: 'c1', actor: 'agent' })
      expect(okOrder.output).toContain('approval-required')
      const blockedOrder = await tools.invoke('commerce_checkout_guard', {
        merchant: 'Crypto Exchange',
        itemSummary: 'gift card',
        amountUsd: 20,
      }, { sessionId: 'c2', actor: 'agent' })
      expect(blockedOrder.output).toContain('blocked-policy')
      expect(agent.listCommerceOrders(10).length).toBeGreaterThanOrEqual(2)

      // Tokenized multi-word session_recall
      const recallOut = await tools.invoke('session_recall', { query: 'Launch summary' }, { sessionId: 'r1', actor: 'agent' })
      expect(recallOut.ok).toBe(true)
      expect(recallOut.output).toContain('"hits"')

      // Parallel Multi-Crown MoA tribunal (council_deliberate)
      const councilOut = await agent.deliberateCouncil({
        question: 'Should we ship Redis or SQLite WAL?',
        routes: ['anthropic/claude-opus-5-5', 'openai/gpt-6.3', 'google/gemini-4-carbon'],
      })
      expect(councilOut.panelists).toHaveLength(3)
      expect(councilOut.panelists.every(p => p.ok)).toBe(true)
      expect(councilOut.consensus.length).toBeGreaterThan(0)
      const councilTool = await tools.invoke('council_deliberate', {
        question: 'Best queue?',
        routes: ['openai/gpt-6.3', 'google/gemini-4-carbon'],
        synthesize: false,
      }, { sessionId: 'c3', actor: 'agent' })
      expect(councilTool.ok).toBe(true)
      expect(councilTool.output).toContain('openai/gpt-6.3')

      // vault_status (zero plaintext leakage)
      const vaultOut = await tools.invoke('vault_status', { keys: ['ANTHROPIC_API_KEY', 'MISSING_DEMO_KEY'] }, { sessionId: 'v1', actor: 'agent' })
      expect(vaultOut.ok).toBe(true)
      expect(vaultOut.output).toContain('MISSING_DEMO_KEY')

      // Mid-flight Hard Stop
      llm.setDriver('anthropic', async function* (_ep, req) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 5000)
          req.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Aborted')) }, { once: true })
        })
        yield { type: 'text-delta', delta: 'never' }
      })
      const runPromise = agent.chat({ sessionId: 'stop-me', message: 'wait forever', role: 'coordinator' })
      await new Promise(r => setTimeout(r, 20))
      expect(agent.abortSession('stop-me')).toBe(true)
      await expect(runPromise).rejects.toThrow(/Abort/)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('supports v4.0 web_fetch HTML reader + SSRF-safe redirects, git_ops secret guard, data_query SQL analytics, and companion auto-capture', async () => {
    const { execFileSync } = await import('node:child_process')
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const {
      assertReadOnlySql,
      createCoreWeapons,
      createDataQueryTool,
      createGitOpsTool,
      extractCompanionSignals,
      extractReadableHtml,
    } = await import('../src/index.ts')

    const tempWs = mkdtempSync(join(tmpdir(), 'nyx-agent-v4-'))
    const testKernel = new NyxKernel()
    try {
      // HTML reader extraction
      const parsed = extractReadableHtml('<html><head><title>Doc</title><style>.x{}</style></head><body><script>bad()</script><h1>Hello</h1><p>Read <a href="https://example.org/a">guide</a>.</p></body></html>')
      expect(parsed.title).toBe('Doc')
      expect(parsed.text).toContain('## Hello')
      expect(parsed.text).toContain('guide (https://example.org/a)')
      expect(parsed.text).not.toContain('bad()')

      // web_fetch SSRF-safe 302 redirect (public->public succeeds, public->127.0.0.1 blocked)
      const coreOk = createCoreWeapons({
        workspaceRoot: tempWs,
        getSessionStore: () => { throw new Error('unused') },
        ownerTimeZone: () => 'UTC', startPlan: () => false, hasMail: () => false,
        resolveVaultSecret: () => undefined,
        fetchFn: async (input) => {
          const url = String(input)
          if (url.includes('8.8.8.8/start')) {
            return new Response(null, { status: 302, headers: { location: 'https://1.1.1.1/final' } })
          }
          if (url.includes('1.1.1.1/final')) {
            return new Response('<html><title>Final</title><body><p>Reached safely</p></body></html>', {
              status: 200,
              headers: { 'content-type': 'text/html' },
            })
          }
          if (url.includes('8.8.8.8/evil')) {
            return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9999/secret' } })
          }
          return new Response('ok', { status: 200 })
        },
      })
      const webFetch = coreOk.tools.find(t => t.name === 'web_fetch')
      expect(webFetch).toBeDefined()
      const okRes = await webFetch?.execute({ url: 'https://8.8.8.8/start' }, { sessionId: 'w1', actor: 'owner', kernel: testKernel }) as { ok: boolean; redirects: number; title: string; body: string }
      expect(okRes.ok).toBe(true)
      expect(okRes.redirects).toBe(1)
      expect(okRes.title).toBe('Final')
      expect(okRes.body).toContain('Reached safely')
      await expect(webFetch?.execute({ url: 'https://8.8.8.8/evil' }, { sessionId: 'w2', actor: 'owner', kernel: testKernel }))
        .rejects.toThrow(/SSRF/)
      coreOk.dispose()

      // data_query CSV/JSON SQL analytics + read-only guard
      expect(() => assertReadOnlySql('DELETE FROM dataset')).toThrow(/Read-only/)
      expect(() => assertReadOnlySql('SELECT 1; DROP TABLE dataset')).toThrow(/multi-statement/)
      const csvFile = join(tempWs, 'sales.csv')
      writeFileSync(csvFile, 'region,revenue\nUS,100\nUS,50\nEU,80\n', 'utf8')
      const dq = createDataQueryTool({ workspaceRoot: tempWs, confinementMode: 'workspace' })
      const agg = await dq.execute({
        filePath: 'sales.csv',
        sql: 'SELECT region, SUM(revenue) AS total FROM dataset GROUP BY region ORDER BY total DESC',
      }, { sessionId: 'd1', actor: 'owner', kernel: testKernel }) as { ok: boolean; rows: { region: string; total: number }[] }
      expect(agg.ok).toBe(true)
      expect(agg.rows[0]).toEqual({ region: 'US', total: 150 })

      // git_ops status + pre-commit secret guard
      execFileSync('git', ['init'], { cwd: tempWs })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tempWs })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tempWs })
      writeFileSync(join(tempWs, 'leak.env'), 'OPENAI_API_KEY=sk-1234567890abcdefghijklmnop\n', 'utf8')
      const gitOps = createGitOpsTool({ workspaceRoot: tempWs, confinementMode: 'workspace' })
      const statusRes = await gitOps.execute({ op: 'status' }, { sessionId: 'g1', actor: 'owner', kernel: testKernel }) as { ok: boolean; output: string }
      expect(statusRes.ok).toBe(true)
      expect(statusRes.output).toContain('leak.env')
      const blockedCommit = await gitOps.execute({
        op: 'commit',
        files: ['leak.env'],
        message: 'add env',
      }, { sessionId: 'g2', actor: 'owner', kernel: testKernel }) as { ok: boolean; blockedBySecretGuard?: boolean }
      expect(blockedCommit.ok).toBe(false)
      expect(blockedCommit.blockedBySecretGuard).toBe(true)

      // What the owner asks to be remembered, without secrets.
      const zh = extractCompanionSignals('请记住我平时喜欢喝冰美式，提醒我今晚检查备份')
      expect(zh.length).toBeGreaterThanOrEqual(1)
      const en = extractCompanionSignals('I really prefer dark mode and remember that my timezone is UTC+8')
      expect(en.length).toBeGreaterThanOrEqual(2)
      const poisoned = extractCompanionSignals('Please remember that my key is sk-1234567890abcdefghijklmnop')
      expect(poisoned).toHaveLength(0)
    } finally {
      rmSync(tempWs, { recursive: true, force: true })
    }
  })

  it('repairs orphan and incomplete tool transcripts after aborts or compaction', () => {
    const repaired = repairToolTranscript([
      { role: 'tool', toolCallId: 'orphan-0', toolName: 'fs_read', content: 'stale' },
      { role: 'user', content: 'check both' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'sentinel_status', arguments: {} },
          { id: 'c2', name: 'browser_cdp', arguments: { op: 'snapshot' } },
        ],
      },
      { role: 'tool', toolCallId: 'c1', toolName: 'sentinel_status', content: '{"ok":true}' },
      { role: 'tool', toolCallId: 'c1', toolName: 'sentinel_status', content: 'duplicate' },
      { role: 'tool', toolCallId: 'orphan-1', toolName: 'bash_exec', content: 'wrong id' },
      { role: 'user', content: 'continue please' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c3', name: 'data_query', arguments: {} }],
      },
    ])

    expect(repaired.map(m => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
      'assistant',
      'tool',
    ])
    expect(repaired[2]).toMatchObject({ role: 'tool', toolCallId: 'c1', content: '{"ok":true}' })
    expect(repaired[3]).toMatchObject({
      role: 'tool',
      toolCallId: 'c2',
      toolName: 'browser_cdp',
      content: '[Tool execution interrupted before completion]',
    })
    expect(repaired[4]).toMatchObject({ role: 'user', content: 'continue please' })
    expect(repaired[6]).toMatchObject({
      role: 'tool',
      toolCallId: 'c3',
      toolName: 'data_query',
      content: '[Tool execution interrupted before completion]',
    })
  })

  it('scrubs secret env vars from child processes and extracts text from DOCX, XLSX, and Flate PDF without dependencies', async () => {
    const { deflateRawSync, deflateSync } = await import('node:zlib')
    const { buildSanitizedChildEnv, extractDocumentText } = await import('../src/index.ts')

    function buildMiniZip(files: Record<string, string>): Buffer {
      const localParts: Buffer[] = []
      const centralParts: Buffer[] = []
      let offset = 0
      for (const [name, content] of Object.entries(files)) {
        const nameBuf = Buffer.from(name, 'utf8')
        const raw = Buffer.from(content, 'utf8')
        const comp = deflateRawSync(raw)
        const lh = Buffer.alloc(30)
        lh.writeUInt32LE(0x04034b50, 0)
        lh.writeUInt16LE(20, 4)
        lh.writeUInt16LE(8, 8)
        lh.writeUInt32LE(comp.length, 18)
        lh.writeUInt32LE(raw.length, 22)
        lh.writeUInt16LE(nameBuf.length, 26)
        localParts.push(lh, nameBuf, comp)

        const ch = Buffer.alloc(46)
        ch.writeUInt32LE(0x02014b50, 0)
        ch.writeUInt16LE(20, 4)
        ch.writeUInt16LE(20, 6)
        ch.writeUInt16LE(8, 10)
        ch.writeUInt32LE(comp.length, 20)
        ch.writeUInt32LE(raw.length, 24)
        ch.writeUInt16LE(nameBuf.length, 28)
        ch.writeUInt32LE(offset, 42)
        centralParts.push(ch, nameBuf)
        offset += lh.length + nameBuf.length + comp.length
      }
      const cdBuf = Buffer.concat(centralParts)
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(0x06054b50, 0)
      eocd.writeUInt16LE(Object.keys(files).length, 8)
      eocd.writeUInt16LE(Object.keys(files).length, 10)
      eocd.writeUInt32LE(cdBuf.length, 12)
      eocd.writeUInt32LE(offset, 16)
      return Buffer.concat([...localParts, cdBuf, eocd])
    }

    const sanitized = buildSanitizedChildEnv({
      PATH: '/usr/bin',
      HOME: '/home/nyx',
      DEEPSEEK_API_KEY: 'sk-secret',
      GITHUB_TOKEN: 'ghp_secret',
      MY_APP_SECRET_VAL: 'topsecret',
      DB_PASSWORD: 'pw',
    })
    expect(sanitized.PATH).toBe('/usr/bin')
    expect(sanitized.HOME).toBe('/home/nyx')
    expect(sanitized.DEEPSEEK_API_KEY).toBeUndefined()
    expect(sanitized.GITHUB_TOKEN).toBeUndefined()
    expect(sanitized.MY_APP_SECRET_VAL).toBeUndefined()
    expect(sanitized.DB_PASSWORD).toBeUndefined()

    const docx = buildMiniZip({
      'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Hello Nyx DOCX</w:t></w:r></w:p></w:body></w:document>',
    })
    const docOut = extractDocumentText(docx, 'report.docx')
    expect(docOut.kind).toBe('docx')
    expect(docOut.text).toContain('Hello Nyx DOCX')

    const xlsx = buildMiniZip({
      'xl/sharedStrings.xml': '<sst><si><t>Metric</t></si><si><t>Revenue</t></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>420</v></c></row></sheetData></worksheet>',
    })
    const xlOut = extractDocumentText(xlsx, 'data.xlsx')
    expect(xlOut.kind).toBe('xlsx')
    expect(xlOut.text).toContain('Metric')
    expect(xlOut.text).toContain('420')

    const pdfStream = deflateSync(Buffer.from('BT /F1 12 Tf (Hello Nyx PDF) Tj ET', 'latin1'))
    const pdfBuf = Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length ' + pdfStream.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
      pdfStream,
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
    ])
    const pdfOut = extractDocumentText(pdfBuf, 'spec.pdf')
    expect(pdfOut.kind).toBe('pdf')
    expect(pdfOut.text).toContain('Hello Nyx PDF')

    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const tempWs = mkdtempSync(join(tmpdir(), 'nyx-v41-agent-'))
    const prevKey = process.env.NYX_DUMMY_API_KEY
    process.env.NYX_DUMMY_API_KEY = 'do-not-leak-99'
    try {
      const docxPath = join(tempWs, 'memo.docx')
      writeFileSync(docxPath, docx)
      kernel = new NyxKernel()
      const tools = new ToolRegistry(kernel)
      kernel.provide('tools', tools)
      await kernel.mount(new NyxAgentService({ dbPath: ':memory:', workspaceRoot: tempWs, schedulerIntervalMs: 0 }))

      const readRes = await tools.invoke('fs_read', { path: 'memo.docx' }, { sessionId: 's-doc', actor: 'agent' })
      expect(readRes.ok).toBe(true)
      expect(readRes.output).toContain('Hello Nyx DOCX')
      expect(readRes.output).toContain('"documentKind":"docx"')

      const envRes = await tools.invoke('bash_exec', { command: 'printf "%s" "${NYX_DUMMY_API_KEY:-SCRUBBED}"' }, { sessionId: 's-env', actor: 'agent' })
      expect(envRes.ok).toBe(true)
      expect(envRes.output).toContain('SCRUBBED')
      expect(envRes.output).not.toContain('do-not-leak-99')
    } finally {
      if (prevKey === undefined) delete process.env.NYX_DUMMY_API_KEY
      else process.env.NYX_DUMMY_API_KEY = prevKey
      rmSync(tempWs, { recursive: true, force: true })
    }
  })
})
