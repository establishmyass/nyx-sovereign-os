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

  it('mounts 6 tools, runs full-duplex steering, vision co-pilot brain, HMAC bridge route, and Sentinel audits', async () => {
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
    expect(tools.list().length).toBe(7) // 1 sentinel + 6 skydive

    skydive.startSession({ surface: 'pc-desktop', mode: 'paced', goal: 'Review PR' })
    skydive.setCopilotBrain(async ({ visualFrame }) => ({
      reply: `Saw ${visualFrame?.windowTitle ?? 'no frame'}`,
      annotations: [{ kind: 'pointer', label: 'Approve', x: 300, y: 400 }],
      proposedAction: { action: 'click', targetLabel: 'Approve PR button', x: 300, y: 400 },
    }))
    skydive.ingestFrame({
      windowTitle: 'GitHub PR #42',
      width: 1280,
      height: 720,
      digest: 'frame-v4',
      summary: 'PR ready',
      imageBase64: Buffer.from('fake-png').toString('base64'),
      mimeType: 'image/png',
    })
    const visionRes = await skydive.runVisionStep('Guide me to approve')
    expect(visionRes.ok).toBe(true)
    expect(visionRes.appliedAnnotations).toBe(1)
    expect(visionRes.queuedActionId).toBeDefined()
    expect(skydive.getLastCopilotReply()).toContain('GitHub PR #42')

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
