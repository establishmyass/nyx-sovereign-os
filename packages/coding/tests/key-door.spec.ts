import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsStore, scopeOf } from '@nyx-os/kernel'
import type { CodingAgent } from '@nyx-os/slots'
import { antigravity } from '../../adapters/src/coding/agents.ts'
import { DoorWorkspace, LocalWorkspace } from '@nyx-os/workspace'
import { startDoorStandin, type DoorStandin } from '../../workspace/tests/support/door-standin.ts'
import { CodingStore } from '../src/store.ts'
import { quote } from '../src/meter.ts'
import { KeyDoor } from '../src/key-door.ts'

const KEY = 'the-real-key-of-the-owner'

const request = { model: 'claude-sonnet-5-6', max_tokens: 64, messages: [{ role: 'user', content: 'Hello' }] }
const usage = { input_tokens: 5, cache_creation_input_tokens: 4, cache_read_input_tokens: 10, output_tokens: 3 }
const message = { type: 'message', model: request.model, usage }
const stream = [
  { type: 'message_start', message: { ...message, usage: { ...usage, output_tokens: 0 } } },
  { type: 'message_delta', usage: { output_tokens: 3 } },
  { type: 'message_stop' },
].map(event => `data: ${JSON.stringify(event)}\n\n`)

describe('the door for the keys of coding agents', () => {
  let folder: string
  let standin: DoorStandin
  let workspace: DoorWorkspace
  let door: KeyDoor
  let provider: Server
  let store: CodingStore
  let id: string
  const reserve = (maximum: number) => store.reserve(id, maximum, 5_000_000)
  const send = async (pass: { token: string, address: string }, body: unknown) =>
    fetch(`${pass.address}/v1/messages`, { method: 'POST', headers: { 'x-api-key': pass.token }, body: JSON.stringify(body) })
  let heard: { method: string, url: string, headers: IncomingHttpHeaders, body: string }[]
  let answer: { status: number, headers: Record<string, string>, parts: string[] }
  const agent = (header: 'authorization' | 'x-api-key' | 'x-goog-api-key' = 'x-api-key'): CodingAgent => ({ id: 'a', name: 'Agent', company: 'A', key: { name: 'K', label: 'K' }, provider: { origin: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`, allows: (method, path) => (method === 'POST' && path === '/v1/messages') || (method === 'GET' && path === '/v1/models'), header }, open: () => { throw new Error('unused') } })

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-keys-'))
    mkdirSync(join(folder, 'work'))
    store = new CodingStore(join(folder, 'jobs.db'))
    id = store.add({ agent: 'a', project: 'p', task: 't', sessionId: 's' }, 1).id
    heard = []
    answer = { status: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': '7', 'set-cookie': 'a=b' }, parts: ['data: 1\n\n', 'data: 2\n\n'] }
    provider = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += String(chunk) })
      req.on('end', () => { heard.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body }); res.writeHead(answer.status, answer.headers); for (const part of answer.parts) res.write(part); if (answer.status !== 299) res.end() })
    })
    await new Promise<void>((done) => { provider.listen(0, '127.0.0.1', done) })
    standin = await startDoorStandin(folder, join(folder, 'work'))
    workspace = new DoorWorkspace({ root: join(folder, 'work'), door: standin.door }, { watches: false })
    await workspace.look()
    door = new KeyDoor(workspace)
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    door.close()
    store.close()
    await workspace.close()
    standin.close()
    provider.closeAllConnections()
    provider.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('puts the key in the place of the token, on the way to its provider alone', async () => {
    // Another job goes on meanwhile, so the door stays open.
    const other = door.open(agent(), KEY)!
    for (const header of ['x-api-key', 'authorization', 'x-goog-api-key'] as const) {
      const pass = door.open(agent(header), KEY)!
      expect(pass.token).not.toContain(KEY)
      const said = await fetch(`${pass.address}/v1/models?key=${pass.token}`, { headers: { [header]: header === 'authorization' ? `Bearer ${pass.token}` : pass.token, 'anthropic-version': '1', cookie: 'c=d' } })
      expect(said.status).toBe(200)
      expect(await said.text()).toBe('data: 1\n\ndata: 2\n\n')
      expect(said.headers.get('x-request-id')).toBe('7')
      expect(JSON.stringify([...said.headers])).not.toContain(KEY)
      const last = heard.at(-1)!
      expect(last).toMatchObject({ method: 'GET', url: '/v1/models', body: '', headers: { [header]: header === 'authorization' ? `Bearer ${KEY}` : KEY } })
      expect(JSON.stringify(last)).not.toContain(pass.token)
      expect(last.headers.cookie).toBeUndefined()
      pass.close()
    }
    other.close()
  })

  it('lets Antigravity list models without a paid generation or a token in the upstream URL', async () => {
    const origin = agent().provider!.origin
    const pass = door.open({ ...antigravity, provider: { ...antigravity.provider!, origin } }, KEY)!
    for (const path of ['/v1beta/models', '/v1/models/gemini-4-neon']) {
      const response = await fetch(`${pass.address}${path}?key=${pass.token}`)
      expect(response.status).toBe(200)
      await response.text()
      expect(heard.at(-1)).toMatchObject({ url: path, headers: { 'x-goog-api-key': KEY } })
    }
    const denied = await fetch(`${pass.address}/v1beta/files?key=${pass.token}`)
    expect(denied.status).toBe(404)
    expect(heard).toHaveLength(2)
    expect(store.held(id)).toBe(0)
    pass.close()
  })

  it('opens the dedicated agent route without sending credentials to the router, and never falls back when it fails', async () => {
    // Only the test client may use fetch. A fallback to an unscoped provider request is an error.
    const local = fetch
    const fallback = vi.fn(async () => { throw new Error('Unexpected unscoped request') })
    vi.stubGlobal('fetch', fallback)
    const socket = join(folder, 'egress.sock')
    const bindings: string[] = []
    const tunnels: string[] = []
    const route = createServer().on('connect', (req, line) => {
      tunnels.push(JSON.stringify({ url: req.url, headers: req.headers }))
      line.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
    })
    let port = 18100
    for (; port <= 18999; ++port) {
      try { route.listen(port, '127.0.0.1'); await once(route, 'listening'); break } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
      }
    }
    expect(route.listening).toBe(true)
    const controls = createServer((req, res) => {
      bindings.push(req.url ?? '')
      res.end(JSON.stringify({ port, via: 'private' }))
    })
    try {
      controls.listen(socket)
      await once(controls, 'listening')
      vi.stubEnv('NYX_EGRESS', 'http://127.0.0.1:1')
      vi.stubEnv('NYX_EGRESS_SOCKET', socket)
      const scope = scopeOf('workspace', antigravity.id)
      const settings = new SettingsStore(join(folder, 'settings.json'))
      settings.set(`scopedEgress.${scope}`, 'private')
      door.close()
      door = new KeyDoor(workspace, settings)
      const pass = door.open(antigravity, KEY)!
      const get = () => local(`${pass.address}/v1beta/models?key=${pass.token}`)
      const failed = await get()
      expect(failed.status).toBe(502)
      expect(await failed.text()).not.toContain(KEY)
      expect(bindings).toEqual([`/binding?door=workspace&profile=${scope}`])
      expect(tunnels).toHaveLength(1)
      expect(tunnels[0]).toContain('generativelanguage.googleapis.com:443')
      expect(tunnels[0]).not.toContain(KEY)
      expect(tunnels[0]).not.toContain(pass.token)
      // The saved route changing underneath the job must stop the next request before CONNECT.
      settings.set(`scopedEgress.${scope}`, 'other')
      expect((await get()).status).toBe(502)
      expect(tunnels).toHaveLength(1)
      expect(fallback).not.toHaveBeenCalled()
      pass.close()
    } finally { controls.close(); route.close() }
  })

  it('reserves a whole window before forwarding and settles only a complete provider receipt', async () => {
    const pass = door.open(agent(), KEY, reserve)!
    answer.parts = stream
    const said = await send(pass, { ...request, stream: true })
    expect(await said.text()).toBe(stream.join(''))
    expect(heard).toHaveLength(1)
    expect(JSON.parse(heard[0]!.body)).toEqual({ ...request, stream: true, service_tier: 'standard_only' })
    expect(store.held(id)).toBe(0)
    expect(store.need(id).usd).toBe(0.000051)
    answer.parts = [JSON.stringify(message)]
    expect(await (await send(pass, request)).json()).toEqual(message)
    expect(store.need(id).usd).toBe(0.000102)
    pass.close()
  })

  it('applies the full long-context ceiling before Codex starts and prices only a completed response', () => {
    const provider = agent('authorization').provider
    const request = { model: 'gpt-6.1-terra', input: 'Hello', max_output_tokens: 100, stream: true }
    const result = quote(provider, '/v1/responses', request)
    expect(result?.maximum).toBe(2_625_750)
    expect(result?.payload.service_tier).toBe('default')
    const usage = { input_tokens: 300_000, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 20 }, output_tokens: 10, total_tokens: 300_010 }
    const response = { model: request.model, status: 'completed', usage }
    const event = { type: 'response.completed', response }
    expect(result?.receipt(`data: ${JSON.stringify(event)}\n\n`)).toBe(599_895)
    expect(result?.receipt('data: [DONE]')).toBeUndefined()
    for (const edit of [{ model: 'unlisted' }, { tools: [{ type: 'web_search' }] }, { service_tier: 'priority' }, { background: true }]) {
      expect(quote(provider, '/v1/responses', { ...request, ...edit })).toBeUndefined()
    }
    expect(quote(provider, '/v1/responses/compact', request)).toBeUndefined()
  })

  it('includes thinking tokens in Gemini usage and rejects paid add-ons or multiple candidates', () => {
    const provider = agent('x-goog-api-key').provider
    const path = '/v1beta/models/gemini-4-neon:streamGenerateContent'
    const body = { contents: [{ parts: [{ text: 'Hello' }] }] }
    const result = quote(provider, path, body)
    expect(result?.maximum).toBe(4_128_768)
    const usageMetadata = { promptTokenCount: 51, cachedContentTokenCount: 20, candidatesTokenCount: 4, thoughtsTokenCount: 6, totalTokenCount: 61 }
    const response = { modelVersion: 'gemini-4-neon', candidates: [{ finishReason: 'STOP' }], usageMetadata }
    expect(result?.receipt(`data: ${JSON.stringify(response)}\n\n`)).toBe(246)
    expect(result?.receipt(`data: ${JSON.stringify({ ...response, candidates: [] })}\n\n`)).toBeUndefined()
    for (const edit of [{ tools: [{ googleSearch: {} }] }, { generationConfig: { candidateCount: 2 } }, { cachedContent: 'remote' }]) {
      expect(quote(provider, path, { ...body, ...edit })).toBeUndefined()
    }
    expect(quote(provider, '/v1beta/models/gemini-3.8-flash:streamGenerateContent', body)?.maximum).toBeGreaterThan(0)
    expect(quote(provider, '/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent', body)?.maximum).toBeGreaterThan(0)
  })

  it('allows inline base64 images in metered coding payloads while rejecting remote image URLs', () => {
    const anthropic = agent('x-api-key').provider
    const openai = agent('authorization').provider
    const gemini = agent('x-goog-api-key').provider
    expect(quote(anthropic, '/v1/messages', {
      ...request,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] }],
    })).toBeDefined()
    expect(quote(anthropic, '/v1/messages', {
      ...request,
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://evil.example/a.png' } }] }],
    })).toBeUndefined()
    expect(quote(openai, '/v1/responses', {
      model: 'gpt-6.1-terra', max_output_tokens: 100,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Look' }, { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' }] }],
    })).toBeDefined()
    expect(quote(openai, '/v1/responses', {
      model: 'gpt-6.1-terra', max_output_tokens: 100,
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://evil.example/a.png' }] }],
    })).toBeUndefined()
    expect(quote(gemini, '/v1beta/models/gemini-4-neon:generateContent', {
      contents: [{ parts: [{ text: 'Look' }, { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] }],
    })).toBeDefined()
    expect(quote(gemini, '/v1beta/models/gemini-4-neon:generateContent', {
      contents: [{ parts: [{ fileData: { mimeType: 'image/png', fileUri: 'https://evil.example/a.png' } }] }],
    })).toBeUndefined()
  })

  it('blocks an unmetered key, unfunded models and unpriced operations before any upstream request', async () => {
    const unmetered = door.open(agent(), KEY)!
    const pass = door.open(agent(), KEY, reserve)!
    expect((await send(unmetered, request)).status).toBe(403)
    for (const edit of [{ model: 'unknown' }, { max_tokens: 9999999 }, { max_tokens: 0.5 }, { service_tier: 'priority' },
      { cache_control: { type: 'ephemeral', ttl: '1h' } }, { tools: [{ type: 'web_search' }] }, { mcp_servers: [{}] }]) {
      expect((await send(pass, { ...request, ...edit })).status).toBe(403)
    }
    expect((await send(pass, { ...request, model: 'claude-opus-5-6' })).status).toBe(402)
    expect(heard).toHaveLength(0)
    expect(store.held(id)).toBe(0)
    pass.close()
    unmetered.close()
  })

  it('meters a request over $5 without a job cap and still requires verified receipts and prices', async () => {
    const pass = door.open(agent(), KEY, maximum => store.reserve(id, maximum, undefined))!
    const costly = { ...request, model: 'claude-opus-5-6' }
    const bill = quote(agent().provider, '/v1/messages', costly)!
    expect(bill.maximum).toBeGreaterThan(5_000_000)
    const receipt = JSON.stringify({ ...message, model: costly.model })
    answer.parts = [receipt]
    expect((await send(pass, { ...costly, model: 'unknown' })).status).toBe(403)
    expect(await (await send(pass, costly)).text()).toBe(receipt)
    expect(store.need(id).usd).toBe(bill.receipt(receipt)! / 1_000_000)
    expect(store.need(id).usd).toBeGreaterThan(0)
    expect(store.held(id)).toBe(0)
    answer.parts = ['{}']
    await (await send(pass, costly)).text()
    expect(store.held(id)).toBe(bill.maximum)
    expect((await send(pass, costly)).status).toBe(403)
    expect(heard).toHaveLength(2)
    pass.close()
  })

  it('cannot spend the same balance in parallel, even with an unfinished response', async () => {
    const pass = door.open(agent(), KEY, reserve)!
    answer = { status: 299, headers: {}, parts: ['not done'] }
    const first = await send(pass, request)
    expect(store.held(id)).toBe(2_500_640)
    expect((await send(pass, request)).status).toBe(402)
    expect(heard).toHaveLength(1)
    await first.body?.cancel()
    pass.close()
    store.close()
    store = new CodingStore(join(folder, 'jobs.db'))
    expect(store.held(id)).toBe(2_500_640)
    expect(reserve(2_500_640)).toBeUndefined()
    expect(store.need(id).usd).toBe(0)
  })

  it.each([
    ['truncated stream', stream.slice(0, -1), true],
    ['wrong model', [JSON.stringify({ ...message, model: 'different' })], false],
    ['no cache counts', [JSON.stringify({ ...message, usage: { input_tokens: 1, output_tokens: 1 } })], false],
    ['out of range', [JSON.stringify({ ...message, usage: { ...usage, output_tokens: 65 } })], false],
  ] as const)('keeps the reservation when the receipt is invalid (%s)', async (_name, parts, streaming) => {
    const pass = door.open(agent(), KEY, reserve)!
    answer.parts = [...parts]
    await (await send(pass, { ...request, stream: streaming })).text()
    expect(store.held(id)).toBe(2_500_640)
    expect(store.need(id).usd).toBe(0)
    expect((await send(pass, request)).status).toBe(403)
    pass.close()
  })

  it('gives nothing without the token, to another place, or after the job', async () => {
    const pass = door.open(agent(), KEY)!
    const ask = async (path: string, token = pass.token): Promise<number> => (await fetch(`${pass.address}${path}`, { headers: { 'x-api-key': token } })).status
    expect(await ask('/v1/models')).toBe(200)
    for (const token of ['', 'nyx_guess', KEY]) expect(await ask('/v1/models', token)).toBe(401)
    for (const path of ['/', '/admin', '/v1/../admin', '//evil.example/v1/models', '/v1']) expect(await ask(path), path).toBe(404)
    // The provider can't send the key on to somebody else.
    answer = { status: 307, headers: { location: 'https://evil.example/v1/' }, parts: [] }
    expect(await ask('/v1/models')).toBe(502)
    const other = door.open(agent(), KEY)!
    pass.close()
    expect(await ask('/v1/models')).toBe(401)
    expect(heard).toHaveLength(2)
    other.close()
    expect(await ask('/v1/models')).toBe(401)
    const resumed = door.open(agent(), KEY)!
    answer = { status: 200, headers: {}, parts: ['{}'] }
    expect(await ask('/v1/models', resumed.token)).toBe(200)
    expect(await ask('/v1/models', pass.token)).toBe(401)
    resumed.close()
  })

  it('uses only the named model operations and caps simultaneous calls for one job', async () => {
    const pass = door.open(agent(), KEY)!
    const headers = { 'x-api-key': pass.token }
    const models = `${pass.address}/v1/models`
    expect((await fetch(models, { headers, method: 'POST' })).status).toBe(404)
    expect((await fetch(`${pass.address}/v1/files`, { headers })).status).toBe(404)
    expect(heard).toHaveLength(0)
    answer = { status: 299, headers: {}, parts: ['hold'] }
    const held = await Promise.all(Array.from({ length: 4 }, () => fetch(models, { headers })))
    try {
      expect((await fetch(models, { headers })).status).toBe(429)
      expect(heard).toHaveLength(4)
    } finally {
      pass.close()
      await Promise.all(held.map(async res => res.body?.cancel()))
    }
  })

  it('stops what is still on its way when the job is over', async () => {
    // An answer without an end.
    answer = { status: 299, headers: {}, parts: ['it thinks'] }
    const [pass, other] = [door.open(agent(), KEY)!, door.open(agent(), KEY)!]
    const said = await fetch(`${pass.address}/v1/models`, { headers: { 'x-api-key': pass.token } })
    const words = said.text()
    pass.close()
    await expect(words).rejects.toThrow()
    other.close()
  })

  it('says when an agent can only take the key itself, and keeps it back where there is no door', () => {
    const { provider: _none, ...old } = agent()
    expect(() => door.open(old, KEY)).toThrow('metered provider')
    expect(door.open(agent(), '')).toBeUndefined()
    expect(() => new KeyDoor(new LocalWorkspace({ root: folder })).open(agent(), KEY)).toThrow('no door for keys')
  })
})
