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

  it('takes a signed sign of life, and nothing about models from a program of before', async () => {
    kernel = new NyxKernel()
    const vault = new CredentialsVault({ homeDir: '/tmp/nyx-mesh-test-vault-none', env: { SOVEREIGN_MESH_SECRET: 'mesh-secret-42' } })
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'admin-tok' })
    const tools = new ToolRegistry(kernel)
    kernel.provide('vault', vault)
    kernel.provide('http', http)
    kernel.provide('tools', tools)

    const mesh = await kernel.mount(new NyxMeshService({ dbPath: ':memory:' }))
    await http.listen()
    expect(tools.list().length).toBe(4)

    const beat = (headers: Record<string, string>): Promise<number> => fetch(`${http?.baseUrl}/nyx/mesh/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ id: 'home-pc', name: 'RTX 5090 Rig', platform: 'windows', status: 'online', telemetry: { gpuAvailable: true, llmEndpoint: 'http://127.0.0.1:21434/v1', llmModels: ['qwen3-32b'] } }),
    }).then(res => res.status)
    expect(await beat({})).toBe(401)
    expect(await beat({ authorization: 'Bearer mesh-secret-42' })).toBe(200)
    expect(mesh.listNodes()).toMatchObject([{ id: 'home-pc', name: 'RTX 5090 Rig', platform: 'windows', status: 'online', telemetryJson: '{}' }])
    const { output } = await tools.invoke('mesh_list_nodes', {}, { sessionId: 's', actor: 'owner' })
    expect(output).toContain('RTX 5090 Rig')
    expect(output).not.toMatch(/qwen3|telemetry/)
    // It only paired, so nobody can run a command there.
    expect((await tools.invoke('mesh_dispatch', { nodeId: 'home-pc', command: 'ls' }, { sessionId: 's', actor: 'owner' })).ok).toBe(false)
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
      const sameName = await pair('Desk')
      expect(sameName.nodeId).not.toBe(desk.nodeId)
      expect(sameName.nodeId).not.toBe(laptop.nodeId)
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
