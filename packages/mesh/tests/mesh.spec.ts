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
    await http.listen()
    expect(tools.list().length).toBe(7)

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
    const body = await card.json() as { name: string }
    expect(body.name).toBe('Nyx OS')
  })
})
