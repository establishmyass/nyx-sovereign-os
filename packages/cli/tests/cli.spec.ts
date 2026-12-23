import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('@nyx-os/cli', () => {
  let os: NyxOsInstance | undefined
  let tempDir: string | undefined

  afterEach(async () => {
    if (os !== undefined) {
      await os.shutdown()
      os = undefined
    }
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true })
      tempDir = undefined
    }
  })

  it('boots full Nyx OS micro-kernel with 85 native weapons, live HTTP routes, and dynamic PC-GPU resolution', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nyx-cli-test-'))
    os = await createNyxOs({
      homeDir: tempDir,
      host: '127.0.0.1',
      port: 0,
      authToken: 'cli-test-tok',
      env: { ...process.env, SOVEREIGN_MESH_SECRET: 'mesh-cli-secret', WHATSAPP_VERIFY_TOKEN: 'wa-ok' },
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
      dreamIntervalMs: 0,
    })
    await os.listen()

    expect(os.tools.list().length).toBe(85)

    const health = await fetch(`${os.http.baseUrl}/api/health`)
    expect(health.status).toBe(200)
    const healthJson = await health.json() as { ok: boolean; name: string; version: string }
    expect(healthJson.ok).toBe(true)
    expect(healthJson.name).toBe('Nyx OS')
    expect(healthJson.version).toBe('2.0.0')

    const wa = await fetch(`${os.http.baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wa-ok&hub.challenge=nyx2026`)
    expect(wa.status).toBe(200)
    expect(await wa.text()).toBe('nyx2026')

    const art = os.agent.publishArtifact({ title: 'Demo', kind: 'markdown-report', content: '# Hi' })
    const goodShare = await fetch(`${os.http.baseUrl}${art.sharePath}`)
    expect(goodShare.status).toBe(200)
    const badShare = await fetch(`${os.http.baseUrl}/share/${art.record.id}?exp=${art.expiresAt}&sig=bad`)
    expect(badShare.status).toBe(403)

    const stopRes = await fetch(`${os.http.baseUrl}/api/chat/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer cli-test-tok' },
      body: JSON.stringify({ sessionId: 'none' }),
    })
    expect(stopRes.status).toBe(200)

    const card = await fetch(`${os.http.baseUrl}/.well-known/agent-card.json`)
    expect(card.status).toBe(200)
    expect((await card.json() as { name: string }).name).toBe('Nyx OS')

    const hb = await fetch(`${os.http.baseUrl}/nyx/mesh/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer mesh-cli-secret' },
      body: JSON.stringify({
        id: 'pc-rtx',
        name: 'Home GPU',
        platform: 'windows',
        status: 'online',
        telemetry: { gpuAvailable: true, llmEndpoint: 'http://100.64.0.9:11434/v1', llmModels: ['qwen4-32b'] },
      }),
    })
    expect(hb.status).toBe(200)

    const endpoint = await os.llm.resolveEndpoint('pc-gpu/qwen4-32b')
    expect(endpoint.baseUrl).toBe('http://100.64.0.9:11434/v1')
    expect(endpoint.model).toBe('qwen4-32b')
  })
})
