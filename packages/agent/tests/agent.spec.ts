import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { NyxKernel, SystemPromptRegistry, ToolRegistry } from '@nyx-os/kernel'
import { NyxLlmService } from '@nyx-os/llm'
import { NyxRouterService } from '@nyx-os/router'
import { NyxSentinelService } from '@nyx-os/sentinel'
import {
  NyxAgentService,
  assertSafeExternalUrl,
  compactMessagesForContext,
  executeBrowserCdpAction,
  isBlockedPrivateIp,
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

  it('compacts long histories and blocks SSRF private/metadata targets', async () => {
    const bigTool = 'x'.repeat(12_000)
    const msgs = Array.from({ length: 24 }, (_, idx) => ({
      role: (idx % 2 === 0 ? 'tool' : 'user') as 'tool' | 'user',
      content: idx === 0 ? bigTool : `msg-${idx}`,
      ...(idx % 2 === 0 ? { toolName: 'fs_read', toolCallId: `id-${idx}` } : {}),
    }))
    const compacted = compactMessagesForContext(msgs, { keepRecent: 10, maxToolOutputChars: 8192 })
    expect(compacted.length).toBe(11)
    expect(compacted[0]?.content).toContain('Compacted earlier conversation')

    expect(isBlockedPrivateIp('127.0.0.1')).toBe(true)
    expect(isBlockedPrivateIp('169.254.169.254')).toBe(true)
    expect(isBlockedPrivateIp('10.0.0.5')).toBe(true)
    expect(isBlockedPrivateIp('8.8.8.8')).toBe(false)
    await expect(assertSafeExternalUrl('http://127.0.0.1:8080/secret')).rejects.toThrow(/SSRF/)
    await expect(assertSafeExternalUrl('http://169.254.169.254/latest/meta-data')).rejects.toThrow(/SSRF/)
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
})
