import { afterEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxHttpServer, NyxKernel, ToolRegistry } from '@nyx-os/kernel'
import { NyxSentinelService } from '@nyx-os/sentinel'
import { NyxSkydiveService } from '../src/index.ts'

describe('@nyx-os/skydive', () => {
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

  it('mounts 5 tools, runs full-duplex steering, serves HMAC bridge route, and writes Sentinel audits', async () => {
    kernel = new NyxKernel()
    const vault = new CredentialsVault({ homeDir: '/tmp/nyx-skydive-test-none', env: { SOVEREIGN_MESH_SECRET: 'sky-sec' } })
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'tok' })
    const tools = new ToolRegistry(kernel)
    kernel.provide('vault', vault)
    kernel.provide('http', http)
    kernel.provide('tools', tools)

    const sentinel = await kernel.mount(new NyxSentinelService({ auditDbPath: ':memory:' }))
    const skydive = await kernel.mount(new NyxSkydiveService({}))
    await http.listen()
    expect(tools.list().length).toBe(6) // 1 sentinel + 5 skydive

    skydive.startSession({ surface: 'pc-desktop', mode: 'paced', goal: 'Review PR' })
    skydive.annotateHud({ kind: 'highlight-box', label: 'Merge button', x: 100, y: 200, width: 120, height: 40 })
    const steered = skydive.ingestUtterance({ transcript: 'Wait stop!', isFinal: true })
    expect(steered.sessionState).toBe('paused')

    const bridge = await fetch(`${http.baseUrl}/nyx/skydive/bridge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sky-sec' },
      body: JSON.stringify({ op: 'frame', windowTitle: 'Code', digest: 'abc1', summary: 'editor open' }),
    })
    expect(bridge.status).toBe(200)
    expect(sentinel.verifyAuditChain().ok).toBe(true)
  })
})
