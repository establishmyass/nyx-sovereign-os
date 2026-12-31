import { describe, expect, it, vi } from 'vitest'
import { runProductivityConnector } from '../src/connectors.ts'
import { PluginClients, type Reach } from '../src/mcp.ts'

describe('external service versions', () => {
  it('keeps full page properties by default and permits an explicit Notion version', async () => {
    for (const selected of [undefined, '2022-06-28', '2025-09-03', '2026-12-01']) {
      const sent: [string, string, unknown][] = []
      const fetchFn: typeof fetch = async (url, init) => {
        expect(new Headers(init?.headers).get('notion-version')).toBe(selected ?? '2026-03-11')
        sent.push([init?.method ?? 'GET', new URL(String(url)).pathname, init?.body ? JSON.parse(String(init.body)) : undefined])
        return Response.json({ ok: true })
      }
      const ctx = { resolveSecret: (name: string) => name === 'NOTION_API_KEY' ? 'standin' : selected, fetchFn }
      await runProductivityConnector('notion', 'search', {}, ctx)
      await runProductivityConnector('notion', 'search', { query: 'shop' }, ctx)
      await runProductivityConnector('notion', 'read_page', { pageId: 'page' }, ctx)
      await runProductivityConnector('notion', 'append_note', { pageId: 'page', text: 'Hello' }, ctx)
      expect(sent).toMatchObject([
        ['POST', '/v1/search', {}],
        ['POST', '/v1/search', { query: 'shop' }],
        ['GET', '/v1/pages/page', undefined],
        ['PATCH', '/v1/blocks/page/children', { children: [{ type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'Hello' } }] } }] }],
      ])
    }
  })

  const clients = (reach: Reach, idleMs?: number): PluginClients => new PluginClients({
    reach, resolveSecret: () => undefined, startProgram: async () => { throw new Error('no programs') },
  }, idleMs)
  const config = { url: 'https://notes.example/mcp' }

  it('releases idle MCP clients only after the last concurrent call finishes', async () => {
    vi.useFakeTimers()
    let starts = 0
    const running = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const client = clients(async (_url, { body }) => {
      const { method, id } = JSON.parse(body ?? '')
      if (method === 'initialize') {
        starts++
        return Response.json({ id, result: { protocolVersion: '2025-11-25' } })
      }
      if (method === 'tools/list' && !runningDone) {
        runningDone = true
        running.resolve()
        await finish.promise
      }
      return Response.json({ id, result: { tools: [] } })
    }, 100)
    let runningDone = false
    try {
      const first = client.tools('notes', 'http', config)
      await running.promise
      await client.tools('notes', 'http', config)
      await vi.advanceTimersByTimeAsync(200)
      await client.tools('notes', 'http', config)
      expect(starts).toBe(1)
      finish.resolve()
      await first
      await vi.advanceTimersByTimeAsync(101)
      await client.tools('notes', 'http', config)
      expect(starts).toBe(2)
    } finally {
      finish.resolve()
      client.closeAll()
      vi.useRealTimers()
    }
  })

  it('uses the negotiated MCP version for the initialized notification and all subsequent requests', async () => {
    for (const selected of ['2025-11-25', '2025-06-18', '2025-03-26', undefined]) {
      const calls: string[] = []
      const client = clients(async (_url, { body, headers }) => {
        const { method, params, id } = JSON.parse(body ?? '')
        calls.push(method)
        if (method === 'initialize') {
          expect(params.protocolVersion).toBe('2025-11-25')
          return Response.json({ id, result: { protocolVersion: selected } })
        }
        expect(headers['mcp-protocol-version']).toBe(selected ?? '2025-06-18')
        return Response.json({ id, result: { tools: [] } })
      })
      await client.tools('notes', 'http', config)
      await client.tools('notes', 'http', config)
      expect(calls).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list'])
    }
  })

  it('retries only an explicitly rejected handshake and stops at a different protocol', async () => {
    const versions: string[] = []
    const client = clients(async (_url, { body, headers }) => {
      const { method, params, id } = JSON.parse(body ?? '')
      if (method === 'initialize') {
        versions.push(params.protocolVersion)
        if (versions.length === 1) return new Response('unsupported protocol version', { status: 400 })
        return Response.json({ id, result: { protocolVersion: '2025-06-18' } })
      }
      expect(headers['mcp-protocol-version']).toBe('2025-06-18')
      return Response.json({ id, result: { tools: [] } })
    })
    await client.tools('notes', 'http', config)
    expect(versions).toEqual(['2025-11-25', '2025-06-18'])
    let requests = 0
    const modern = clients(async () => { requests += 1; return Response.json({ id: 1, result: { protocolVersion: '2026-07-28' } }) })
    await expect(modern.tools('notes', 'http', config)).rejects.toThrow('different MCP version')
    expect(requests).toBe(1)
  })
})
