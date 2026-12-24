import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxHttpServer, NyxKernel, ToolRegistry } from '@nyx-os/kernel'
import { NyxMeshService } from '../src/index.ts'

describe('@nyx-os/mesh', () => {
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

  it('accepts signed heartbeat with PC GPU telemetry and exposes A2A agent card', async () => {
    kernel = new NyxKernel()
    const vault = new CredentialsVault({ homeDir: '/tmp/nyx-mesh-test-vault-none', env: { SOVEREIGN_MESH_SECRET: 'mesh-secret-42' } })
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'admin-tok' })
    const tools = new ToolRegistry(kernel)
    kernel.provide('vault', vault)
    kernel.provide('http', http)
    kernel.provide('tools', tools)

    const mesh = await kernel.mount(new NyxMeshService({ dbPath: ':memory:', a2aPublicCard: true }))
    mesh.setA2AInboundHandler(async ({ spotlightedText }) => `Echoed safely: ${spotlightedText.includes('UNTRUSTED_A2A_PEER_MESSAGE')}`)
    await http.listen()
    expect(tools.list().length).toBe(8)

    const unauth = await fetch(`${http.baseUrl}/nyx/mesh/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'home-pc' }),
    })
    expect(unauth.status).toBe(401)

    const ok = await fetch(`${http.baseUrl}/nyx/mesh/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer mesh-secret-42' },
      body: JSON.stringify({
        id: 'home-pc',
        name: 'RTX 5090 Rig',
        platform: 'windows',
        status: 'online',
        telemetry: { gpuAvailable: true, llmEndpoint: 'http://127.0.0.1:21434/v1', llmModels: ['qwen3-32b'] },
      }),
    })
    expect(ok.status).toBe(200)
    expect(mesh.listOnlinePcGpuNodes()).toHaveLength(1)
    expect(mesh.listOnlinePcGpuNodes()[0]?.models).toEqual(['qwen3-32b'])

    const card = await fetch(`${http.baseUrl}/.well-known/agent-card.json`)
    expect(card.status).toBe(200)
    const body = await card.json() as { name: string; version: string }
    expect(body.name).toBe('Nyx OS')
    expect(body.version).toBe('4.1.0')

    const a2aUnauth = await fetch(`${http.baseUrl}/a2a/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { text: 'hi' } } }),
    })
    expect(a2aUnauth.status).toBe(401)

    const a2aSend = await fetch(`${http.baseUrl}/a2a/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer mesh-secret-42' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { parts: [{ text: 'ping peer' }] } } }),
    })
    expect(a2aSend.status).toBe(200)
    const sendJson = await a2aSend.json() as { result: { id: string; status: { state: string }; artifacts: { parts: { text: string }[] }[] } }
    expect(sendJson.result.status.state).toBe('completed')
    expect(sendJson.result.artifacts[0]?.parts[0]?.text).toBe('Echoed safely: true')

    const a2aGet = await fetch(`${http.baseUrl}/a2a/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer mesh-secret-42' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'GetTask', params: { id: sendJson.result.id } }),
    })
    expect(a2aGet.status).toBe(200)
    const getJson = await a2aGet.json() as { result: { id: string; status: { state: string } } }
    expect(getJson.result.id).toBe(sendJson.result.id)
    expect(getJson.result.status.state).toBe('completed')
  })

  it('pairs each PC with a code that works once and a key of its own', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'nyx-mesh-pair-'))
    try {
      kernel = new NyxKernel()
      http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'admin-tok' })
      kernel.provide('vault', new CredentialsVault({ homeDir: folder, env: { SOVEREIGN_MESH_SECRET: 'shared-secret-88' } }))
      kernel.provide('http', http)
      const mesh = await kernel.mount(new NyxMeshService({ dbPath: ':memory:' }))
      await http.listen()
      const base = http.baseUrl
      const send = (path: string, body: object, headers: Record<string, string> = {}): Promise<Response> =>
        fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
      const pair = async (name: string): Promise<{ nodeId: string, meshSecret: string }> => {
        const { code } = mesh.createPairingCode(60_000)
        expect(code).toMatch(/^\d{6}$/)
        const first = await send('/nyx/mesh/pair', { code, nodeId: 'home-pc', name, platform: 'windows' })
        expect(first.status).toBe(200)
        expect((await send('/nyx/mesh/pair', { code, nodeId: 'pc-evil' })).status).toBe(401)
        return await first.json() as { nodeId: string, meshSecret: string }
      }
      const beat = async (as: string, id: string, key: string): Promise<number> => {
        const body = { id, name: 'x' }
        const signature = `sha256=${createHmac('sha256', key).update(JSON.stringify(body)).digest('hex')}`
        return (await send('/nyx/mesh/heartbeat', body, { 'x-nyx-node': as, 'x-nyx-signature': signature })).status
      }

      const desk = await pair('Desk')
      const laptop = await pair('Laptop')
      expect(desk.nodeId).toBe('home-pc')
      // Both suggest the same id, and neither pushes the other out.
      expect(laptop.nodeId).toMatch(/^home-pc-[0-9a-f]{4}$/)
      expect(new Set([desk.meshSecret, laptop.meshSecret, 'shared-secret-88']).size).toBe(3)
      expect(await beat(desk.nodeId, desk.nodeId, desk.meshSecret)).toBe(200)
      expect(await beat(laptop.nodeId, desk.nodeId, laptop.meshSecret)).toBe(403)
      expect(await beat(desk.nodeId, desk.nodeId, laptop.meshSecret)).toBe(401)

      expect(mesh.removeNode(desk.nodeId)).toBe(true)
      expect(await beat(desk.nodeId, desk.nodeId, desk.meshSecret)).toBe(401)
      expect(await beat(laptop.nodeId, laptop.nodeId, laptop.meshSecret)).toBe(200)
      expect(await beat('by-hand', 'by-hand', 'shared-secret-88')).toBe(200)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
