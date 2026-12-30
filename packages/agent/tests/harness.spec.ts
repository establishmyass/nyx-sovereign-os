import { describe, expect, it, vi } from 'vitest'
import { NyxKernel } from '@nyx-os/kernel'
import { profileOf, type LlmStreamRequest } from '@nyx-os/llm'
import type { MemoryReference, NyxMemoryService } from '@nyx-os/memory'
import { sourceKindsOf } from '../src/context.ts'
import type { AgentParts } from '../src/parts.ts'
import { AgentSessionStore, repairToolTranscript } from '../src/session-store.ts'
import { readStanding, Reading } from '../src/turn/conversation.ts'
import { startCacheKeepalive } from '../src/turn/keepalive.ts'
import { buildRequest, formatTurnMeter } from '../src/turn/request.ts'
import type { Turn } from '../src/turn/turn.ts'
import { createContextTool } from '../src/weapons/context-tool.ts'

function makeTurn(store: AgentSessionStore, overrides: Partial<Turn> = {}): Turn {
  const session = store.ensureSession({ id: 's' })
  return {
    run: {
      id: 'r1',
      sessionId: 's',
      parentId: '',
      baseMessageId: 0,
      controller: new AbortController(),
      clock: { workedMs: 0 },
      workLimitMs: 600_000,
    },
    req: { sessionId: 's', message: 'Check it' },
    session,
    helper: undefined,
    reader: undefined,
    role: 'main-conversation',
    actor: 'owner',
    route: { route: 'anthropic/claude-sonnet-4-6', fallbackRoute: undefined, effort: undefined, mayDispatch: () => true },
    isOwners: true,
    asked: [],
    timeZone: 'UTC',
    allowedTools: undefined,
    systemPrompt: 'You are Nyx.',
    maxSteps: 10,
    signal: new AbortController().signal,
    repeated: { stuckOn: undefined },
    opener: 'session_recall',
    canFold: true,
    reading: new Reading(),
    shownTools: undefined,
    toolsThere: undefined,
    steps: 0,
    lastStepNote: undefined,
    lostAnswers: 0,
    text: '',
    thinking: '',
    saidNothing: false,
    routeUsed: 'anthropic/claude-sonnet-4-6',
    hasRemembered: false,
    hasLearned: false,
    meter: {
      startedAt: Date.now() - 30_000,
      startedCostUsd: 0.1,
      inputTokens: 8_000,
      outputTokens: 600,
      cacheReadTokens: 12_000,
      lastCacheTokens: 12_000,
      lastContextTokens: 10_000,
      lastContextRoom: 100_000,
      lastRequest: undefined,
    },
    ...overrides,
  } as unknown as Turn
}

function makeParts(store: AgentSessionStore, extra: Partial<AgentParts> = {}): AgentParts {
  return {
    store,
    routeFor: () => ({ route: 'anthropic/claude-sonnet-4-6' }),
    llm: {
      profile: () => ({ ...profileOf('anthropic/claude-sonnet-4-6', 200_000), history: 120_000 }),
      seesPictures: () => true,
      complete: vi.fn(async () => ({ text: 'ok' })),
    },
    router: {
      dailySummary: () => ({ totalCostUsd: 0.125 }),
      isUsedUp: () => false,
      effortOf: () => undefined,
      resolveRolePlan: () => undefined,
    },
    foundTools: { in: () => new Set<string>(), add: () => undefined },
    abilities: { ofTool: () => undefined },
    options: {},
    teammates: { get: () => undefined },
    ...extra,
  } as unknown as AgentParts
}

describe('FreeHand-inspired harness mechanisms', () => {
  describe('compact per-turn meter', () => {
    it('keeps intermediate steps prefix-cache immutable and attaches the compact meter on final steps and persisted context checkpoints', async () => {
      const store = new AgentSessionStore()
      try {
        const turn = makeTurn(store, { maxSteps: 2 })
        const parts = makeParts(store)
        store.appendMessage('s', { role: 'user', content: 'Run checks' })

        const step1 = await buildRequest(parts, turn)
        expect(turn.steps).toBe(1)
        expect(step1.messages.at(-1)?.content).not.toContain('[meter]')
        expect(turn.meter.lastRequest).toBe(step1)

        store.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash_exec', arguments: { command: 'echo ok' } }] })
        store.appendMessage('s', { role: 'tool', content: 'ok', toolName: 'bash_exec', toolCallId: 'c1' })

        // Final step (step 2/2) includes the compact single-line meter right above the wrap-up note.
        const step2 = await buildRequest(parts, turn)
        expect(turn.steps).toBe(2)
        expect(step2.messages[0]?.content).not.toContain('[meter]')
        expect(step2.messages.at(-1)?.content).toContain('[meter] step 2/2 | context ')
        expect(step2.messages.at(-1)?.content).toContain('cached 60%')
        expect(step2.messages.at(-1)?.content).toContain('$0.025')
        expect(formatTurnMeter(parts, turn)).toMatch(/^\[meter\] step 2\/2 \| context \d+% \(\d+\/\d+ tok\) \| cached 60% \| \$0\.025 \| \d+\.\dm$/)
      } finally { store.close() }
    })

    it('keeps a photo and its surrounding text when only the unavailable text fallback has a tiny window', async () => {
      const store = new AgentSessionStore()
      try {
        const turn = makeTurn(store, { route: { route: 'vision', fallbackRoute: 'text' } })
        const parts = makeParts(store, {
          llm: {
            profile: (id: string) => profileOf(id, id === 'text' ? 4096 : 128_000),
            seesPictures: (id: string) => id === 'vision',
          } as unknown as AgentParts['llm'],
        })
        const long = 'Detailed report '.repeat(1700)
        store.appendMessage('s', { role: 'user', content: long, attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AA==' }] })
        const req = await buildRequest(parts, turn)
        expect(req.fallbackRoute).toBeUndefined()
        expect(req.messages.at(-1)?.content).toContain(long)
      } finally { store.close() }
    })

    it('fits earlier photos to the selected vision window before dispatch and avoids replaying the same fallback', async () => {
      const store = new AgentSessionStore()
      try {
        const turn = makeTurn(store, { route: { route: 'text', fallbackRoute: 'vision' } })
        const parts = makeParts(store, {
          llm: {
            profile: (route: string) => profileOf(route, route === 'vision' ? 8192 : 128_000),
            seesPictures: (route: string) => route === 'vision',
            complete: async () => ({ text: 'Earlier request.' }),
          } as unknown as AgentParts['llm'],
        })
        store.appendMessage('s', { role: 'user', content: 'Read my chart.', attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AA==' }] })
        store.appendMessage('s', { role: 'assistant', content: 'Data '.repeat(3200) })
        store.appendMessage('s', { role: 'user', content: 'What does the label mean?' })
        const req = await buildRequest(parts, turn)
        expect(req.route).toBe('vision')
        expect(req.fallbackRoute).toBeUndefined()
        expect(turn.meter.lastContextRoom).toBe(4096)
        expect(turn.meter.lastContextTokens).toBeLessThanOrEqual(4096)
        expect(req.messages.at(-1)?.content).toContain('label')
        expect(req.messages.some(row => row.attachments?.length)).toBe(true)
      } finally { store.close() }
    })

    it('persists the compact meter inside context_told checkpoints so subsequent steps keep an identical prefix', async () => {
      const store = new AgentSessionStore()
      try {
        const turn = makeTurn(store, { maxSteps: 10 })
        const parts = makeParts(store, {
          llm: {
            profile: () => ({ ...profileOf('anthropic/claude-sonnet-4-6', 20_000), history: 10_000 }),
            seesPictures: () => true,
            complete: vi.fn(async () => ({ text: 'ok' })),
          } as unknown as AgentParts['llm'],
        })
        store.appendMessage('s', { role: 'user', content: 'First task details. '.repeat(260) })
        store.appendMessage('s', { role: 'assistant', content: 'Done first task. '.repeat(260) })
        store.appendMessage('s', { role: 'user', content: 'Second task details. '.repeat(260) })
        store.appendMessage('s', { role: 'assistant', content: 'Done second task. '.repeat(260) })
        store.appendMessage('s', { role: 'user', content: 'Current question.' })

        const req1 = await buildRequest(parts, turn)
        expect(req1.messages.at(-1)?.content).toContain('[meter] step 1/10 | context ')
        expect(req1.messages.at(-1)?.content).toContain('Your context is ')

        store.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash_exec', arguments: {} }] })
        store.appendMessage('s', { role: 'tool', content: 'ok', toolName: 'bash_exec', toolCallId: 'c1' })

        const req2 = await buildRequest(parts, turn)
        // Everything sent in req1 remains byte-for-byte identical in req2 for prefix caching.
        expect(req2.messages.slice(0, req1.messages.length)).toEqual(req1.messages)
      } finally { store.close() }
    })
  })

  describe('Anthropic prompt-cache keepalive', () => {
    it('pings auxiliary 1-token cache refreshes on Anthropic routes with large prefixes and stops cleanly', async () => {
      const store = new AgentSessionStore()
      try {
        const calls: LlmStreamRequest[] = []
        const parts = makeParts(store, {
          llm: {
            profile: () => profileOf('anthropic/claude-sonnet-4-6', 200_000),
            seesPictures: () => true,
            complete: vi.fn(async (req: LlmStreamRequest) => { calls.push(req); return { text: '' } }),
          } as unknown as AgentParts['llm'],
        })
        const turn = makeTurn(store)
        turn.meter.lastRequest = {
          route: 'anthropic/claude-sonnet-4-6',
          systemPrompt: 'You are Nyx.',
          messages: [{ role: 'user', content: 'Long context' }],
          purpose: 'interactive',
          sessionId: 's',
        }

        const stop = startCacheKeepalive(parts, turn, { intervalMs: 15, minTokens: 4_000, maxPings: 2 })
        await expect.poll(() => calls.length, { timeout: 2_000 }).toBe(2)
        await new Promise(done => setTimeout(done, 40))
        stop()

        expect(calls).toHaveLength(2)
        expect(calls[0]).toMatchObject({
          route: 'anthropic/claude-sonnet-4-6',
          maxTokens: 1,
          maxBilledOutputTokens: 1,
          purpose: 'auxiliary',
          enablePromptCaching: true,
          maxRetries: 0,
        })
      } finally { store.close() }
    })

    it('supports openrouter/anthropic routes, pins pings to turn.routeUsed, and drops fallbackRoute', async () => {
      const store = new AgentSessionStore()
      try {
        const calls: LlmStreamRequest[] = []
        const parts = makeParts(store, {
          llm: {
            profile: () => profileOf('openrouter/anthropic/claude-sonnet-5-6', 200_000),
            seesPictures: () => true,
            complete: vi.fn(async (req: LlmStreamRequest) => { calls.push(req); return { text: '' } }),
          } as unknown as AgentParts['llm'],
        })
        const turn = makeTurn(store, { routeUsed: 'openrouter/anthropic/claude-sonnet-5-6' })
        turn.meter.lastRequest = {
          route: 'openai/gpt-6.2-sol',
          fallbackRoute: 'openrouter/anthropic/claude-sonnet-5-6',
          systemPrompt: 'You are Nyx.',
          messages: [{ role: 'user', content: 'Long context' }],
          purpose: 'interactive',
          sessionId: 's',
        }

        const stop = startCacheKeepalive(parts, turn, { intervalMs: 15, minTokens: 4_000, maxPings: 1 })
        await expect.poll(() => calls.length, { timeout: 2_000 }).toBe(1)
        stop()

        expect(calls[0]?.route).toBe('openrouter/anthropic/claude-sonnet-5-6')
        expect(calls[0]?.fallbackRoute).toBeUndefined()
      } finally { store.close() }
    })

    it('skips keepalive for non-Anthropic routes, small prefixes, disabled setting, or blocked dispatch', async () => {
      const store = new AgentSessionStore()
      try {
        const complete = vi.fn(async () => ({ text: '' }))
        const baseReq: LlmStreamRequest = { route: 'anthropic/claude-sonnet-4-6', systemPrompt: 's', messages: [{ role: 'user', content: 'hi' }], purpose: 'interactive', sessionId: 's' }
        const parts = makeParts(store, { llm: { complete } as unknown as AgentParts['llm'] })

        const nonAnthropic = makeTurn(store, { routeUsed: 'openai/gpt-5.4' })
        nonAnthropic.meter.lastRequest = { ...baseReq, route: 'openai/gpt-5.4' }
        const stop1 = startCacheKeepalive(parts, nonAnthropic, { intervalMs: 10, minTokens: 1_000 })

        const small = makeTurn(store)
        small.meter.lastContextTokens = 500
        small.meter.lastCacheTokens = 0
        small.meter.lastRequest = baseReq
        const stop2 = startCacheKeepalive(parts, small, { intervalMs: 10, minTokens: 4_000 })

        const disabledParts = makeParts(store, {
          llm: { complete } as unknown as AgentParts['llm'],
          settings: { get: (key: string) => key === 'promptCacheKeepalive' ? false : undefined } as unknown as AgentParts['settings'],
        })
        const disabledTurn = makeTurn(store)
        disabledTurn.meter.lastRequest = baseReq
        const stop3 = startCacheKeepalive(disabledParts, disabledTurn, { intervalMs: 10, minTokens: 1_000 })

        const blockedTurn = makeTurn(store, { route: { route: 'anthropic/claude-sonnet-4-6', mayDispatch: () => false } as Turn['route'] })
        blockedTurn.meter.lastRequest = baseReq
        const stop4 = startCacheKeepalive(parts, blockedTurn, { intervalMs: 10, minTokens: 1_000 })

        await new Promise(done => setTimeout(done, 50))
        stop1(); stop2(); stop3(); stop4()
        expect(complete).not.toHaveBeenCalled()
      } finally { store.close() }
    })
  })

  describe('context_fold selective tool output pruning (op: "prune")', () => {
    it('shortens bulky earlier tool outputs in place while preserving toolCallId pairing, provenance, and archived originals', async () => {
      const store = new AgentSessionStore()
      try {
        store.ensureSession({ id: 's' })
        store.appendMessage('s', { role: 'user', content: 'Inspect logs and screenshot.' })
        store.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash_exec', arguments: { command: 'cat app.log' } }] })
        const bulkyTool = store.appendMessage('s', {
          role: 'tool',
          content: 'INFO line\n'.repeat(1_500) + '[Attached Document: trace.log]\nerror=42',
          toolName: 'bash_exec',
          toolCallId: 'c1',
          attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }],
        })
        store.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'context_fold', arguments: {} }] })

        const parts = makeParts(store)
        const tool = createContextTool(parts)
        const result = await tool.execute(
          { op: 'prune', messageIds: [bulkyTool.id], note: 'App log showed error=42 in trace.log.' },
          { sessionId: 's', actor: 'owner', kernel: new NyxKernel() },
        ) as { pruned: string[], freed: string }

        expect(result.pruned).toEqual([`#${bulkyTool.id}`])
        expect(result.freed).toMatch(/^about \d+ tokens$/)
        store.appendMessage('s', { role: 'tool', content: JSON.stringify(result), toolName: 'context_fold', toolCallId: 'c2' })

        const rows = readStanding(parts, 's', 'session_recall')
        const prunedRow = rows.find(row => row.id === bulkyTool.id)
        expect(prunedRow).toBeDefined()
        expect(prunedRow?.role).toBe('tool')
        expect(prunedRow?.toolCallId).toBe('c1')
        expect(prunedRow?.toolName).toBe('bash_exec')
        expect(prunedRow?.attachments).toBeUndefined()
        expect(prunedRow?.content).toBe(`[Pruned tool output #${bulkyTool.id}: App log showed error=42 in trace.log. — open #${bulkyTool.id} with session_recall for full output.]`)
        // Provenance from both the tool output, document marker, and stripped image attachment stays intact.
        expect(sourceKindsOf(rows).toSorted()).toEqual(['document', 'image', 'tool'])

        // Tool-call pairing stays valid so repairToolTranscript injects zero synthetic interruption messages.
        const repaired = repairToolTranscript(rows.map(row => ({
          role: row.role,
          content: row.content,
          ...(row.toolCalls.length > 0 ? { toolCalls: row.toolCalls } : {}),
          ...(row.toolCallId === undefined ? {} : { toolCallId: row.toolCallId }),
          ...(row.toolName === undefined ? {} : { toolName: row.toolName }),
        })))
        expect(JSON.stringify(repaired)).not.toContain('Tool execution interrupted')
        expect(repaired.find(msg => msg.role === 'tool' && msg.toolCallId === 'c1')?.content).toContain('Pruned tool output')

        // Archived full original remains untouched for session_recall.
        expect(store.getMessage(bulkyTool.id)?.content).toContain('error=42')
        expect(store.getMessage(bulkyTool.id)?.content.length).toBeGreaterThan(10_000)

        // Rejects non-tool messages.
        expect(() => tool.execute(
          { op: 'prune', messageIds: [1], note: 'Cannot prune user row.' },
          { sessionId: 's', actor: 'owner', kernel: new NyxKernel() },
        )).toThrow('No earlier tool outputs matched')
      } finally { store.close() }
    })

    it('falls back to original tool output when a memory reference on the pruned summary is revoked, and cleans up on takeBackFrom', async () => {
      const store = new AgentSessionStore()
      try {
        store.ensureSession({ id: 's' })
        const ref: MemoryReference = { kind: 'memory', id: 'mem_secret', version: 1, scope: 'private:primary' }
        let active = true
        const memory = {
          resolveReference: (r: MemoryReference) => active && r.id === ref.id ? { id: r.id, content: 'Secret fact' } : undefined,
        } as unknown as NyxMemoryService

        store.appendMessage('s', { role: 'user', content: 'Check secret.' })
        const call = store.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash_exec', arguments: {} }] })
        const bulky = store.appendMessage('s', { role: 'tool', content: 'raw output '.repeat(400), toolName: 'bash_exec', toolCallId: 'c1' })
        const foldCall = store.appendMessage('s', { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'context_fold', arguments: {} }], contextRefs: [ref] })

        const parts = makeParts(store, { memory })
        const tool = createContextTool(parts)
        await tool.execute(
          { op: 'prune', messageIds: [bulky.id], note: 'Referenced secret fact.' },
          { sessionId: 's', actor: 'owner', kernel: new NyxKernel(), callId: `${foldCall.id}:c2` },
        )
        expect(readStanding(parts, 's', 'session_recall').find(row => row.id === bulky.id)?.content).toContain('Pruned tool output')

        // Once the referenced memory is revoked, the pruned summary written with it is no longer shown.
        active = false
        const afterRevoke = readStanding(parts, 's', 'session_recall').find(row => row.id === bulky.id)
        expect(afterRevoke?.content).toContain('raw output')
        expect(afterRevoke?.content).not.toContain('Referenced secret fact')

        // Rewinding messages deletes pruned rows at or after the cut point.
        expect(store.notes.takeBackFrom('s', call.id)).toBe(true)
        expect(store.notes.pruned('s').size).toBe(0)
      } finally { store.close() }
    })
  })
})
