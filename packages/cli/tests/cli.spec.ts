import { totpCode, totpStep } from '@nyx-os/auth'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startDeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, exportSovereignBackup, importSovereignBackup, type NyxOsInstance } from '../src/index.ts'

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

  it('boots full Nyx OS v4.1 micro-kernel with 102 native weapons, live HTTP/A2A routes, and dynamic PC-GPU resolution', async () => {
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

    expect(os.tools.list().length).toBe(102)

    const health = await fetch(`${os.http.baseUrl}/api/health`)
    expect(health.status).toBe(200)
    const healthJson = await health.json() as { ok: boolean; name: string; version: string }
    expect(healthJson.ok).toBe(true)
    expect(healthJson.name).toBe('Nyx OS')
    expect(healthJson.version).toBe('4.1.0')

    const wa = await fetch(`${os.http.baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wa-ok&hub.challenge=nyx2026`)
    expect(wa.status).toBe(200)
    expect(await wa.text()).toBe('nyx2026')

    const art = os.agent.publishArtifact({ title: 'Demo', kind: 'markdown-report', content: '# Hi' })
    const goodShare = await fetch(`${os.http.baseUrl}${art.sharePath}`)
    expect(goodShare.status).toBe(200)
    expect(goodShare.headers.get('content-security-policy')).toContain('sandbox allow-scripts')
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
    const cardJson = await card.json() as { name: string; version: string }
    expect(cardJson.name).toBe('Nyx OS')
    expect(cardJson.version).toBe('4.1.0')

    // End-to-end A2A JSON-RPC 2.0 SendMessage wired through createNyxOs
    os.llm.setDriver('anthropic', async function* () {
      yield { type: 'text-delta', delta: 'A2A peer verdict OK' }
      yield { type: 'done', stopReason: 'end_turn', routeUsed: 'anthropic/claude-opus-5-5' }
    })
    const a2aRes = await fetch(`${os.http.baseUrl}/a2a/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer mesh-cli-secret' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'SendMessage', params: { message: { text: 'status check' } } }),
    })
    expect(a2aRes.status).toBe(200)
    const a2aJson = await a2aRes.json() as { result: { status: { state: string }; artifacts: { parts: { text: string }[] }[] } }
    expect(a2aJson.result.status.state).toBe('completed')
    expect(a2aJson.result.artifacts[0]?.parts[0]?.text).toContain('A2A peer verdict OK')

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

  it('opens only for a signed-in device once the owner has set up', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nyx-cli-auth-'))
    os = await createNyxOs({
      homeDir: tempDir,
      workspaceRoot: tempDir,
      port: 0,
      authToken: 'cli-test-tok',
      env: { SOVEREIGN_MESH_SECRET: 'mesh-cli-secret' },
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
      dreamIntervalMs: 0,
      scryptCost: 1024,
    })
    await os.listen()
    const post = async (path: string, body: object): Promise<{ status: number, data: Record<string, string>, cookie: string }> => {
      const res = await fetch(`${os!.http.baseUrl}${path}`, { method: 'POST', body: JSON.stringify(body) })
      return { status: res.status, data: await res.json() as Record<string, string>, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' }
    }
    const offer = await post('/api/auth/setup/start', { token: 'cli-test-tok' })
    const code = totpCode(offer.data.secret ?? '', totpStep())
    const done = await post('/api/auth/setup/finish', { token: 'cli-test-tok', draftId: offer.data.draftId, password: 'quiet moon over water', code })
    expect(done.status).toBe(200)

    const overview = (headers: Record<string, string>): Promise<number> => fetch(`${os!.http.baseUrl}/api/overview`, { headers }).then(res => res.status)
    expect(await overview({ cookie: done.cookie })).toBe(200)
    expect(await overview({ authorization: 'Bearer cli-test-tok' })).toBe(401)
    expect(await overview({ cookie: 'nyx_session=cli-test-tok' })).toBe(401)
    // The start-up token is no longer a key for other agents either.
    const rpc = (key: string): Promise<number> => fetch(`${os!.http.baseUrl}/a2a/jsonrpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'Nothing' }),
    }).then(res => res.status)
    expect(await rpc('cli-test-tok')).toBe(401)
    expect(await rpc('mesh-cli-secret')).toBe(200)

    // She can't read the sign-in data with her own file tools.
    const read = await os.tools.invoke('fs_read', { path: join(tempDir, 'state', 'auth.sqlite') }, { sessionId: 's', actor: 'agent' })
    expect(read.ok).toBe(false)

    // A restored backup signs every device out, so a removed one can't come back.
    const copy = join(tempDir, 'copy.nyxbak')
    exportSovereignBackup({ homeDir: tempDir, outPath: copy, passphrase: 'a long passphrase' })
    const restored = join(tempDir, 'restored')
    importSovereignBackup({ homeDir: restored, inPath: copy, passphrase: 'a long passphrase' })
    const again = await createNyxOs({ homeDir: restored, workspaceRoot: tempDir, port: 0, env: {}, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, dreamIntervalMs: 0 })
    expect(again.auth.isSetUp).toBe(true)
    expect(again.auth.listDevices()).toEqual([])
    await again.shutdown()
  })

  it('finishes a job with tools on DeepSeek using only an API key', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nyx-cli-deepseek-'))
    writeFileSync(join(tempDir, 'note.txt'), 'The meeting is at nine.')
    const standin = await startDeepSeekStandin({
      replies: [
        { reasoning: 'Read the note.', toolCalls: [{ name: 'fs_read', arguments: { path: join(tempDir, 'note.txt') } }] },
        { reasoning: 'Now answer.', content: 'At nine.' },
        { content: 'Yes, nine.' },
      ],
    })
    try {
      os = await createNyxOs({
        homeDir: tempDir,
        workspaceRoot: tempDir,
        env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl, ANTHROPIC_OAUTH_TOKEN: 'a-plan-token' },
        enableTelegramPolling: false,
        watchdogIntervalMs: 0,
        schedulerIntervalMs: 0,
        dreamIntervalMs: 0,
      })
      // A plan token is ignored, and no plan is assumed to pay for the calls.
      expect(os.llm.allowPlanSignIn).toBe(false)
      expect(os.router.fleetStatus().subscriptions).toEqual([])

      const first = await os.agent.chat({ sessionId: 's1', message: 'When is the meeting?' })
      expect(first).toMatchObject({ text: 'At nine.', steps: 2, routeUsed: 'deepseek/deepseek-flash' })
      const second = await os.agent.chat({ sessionId: 's1', message: 'Sure?' })
      expect(second.text).toBe('Yes, nine.')
      expect(standin.refusals).toEqual([])
      expect(os.router.dailySummary().totalCostUsd).toBeGreaterThan(0)
    } finally {
      await standin.close()
    }
  })

  it('exports and restores encrypted transactional SQLite + Vault snapshots and rejects tampering', async () => {
    const srcDir = mkdtempSync(join(tmpdir(), 'nyx-bak-src-'))
    const dstDir = mkdtempSync(join(tmpdir(), 'nyx-bak-dst-'))
    const bakPath = join(srcDir, 'snapshot.nyxbak')
    try {
      const booted = await createNyxOs({
        homeDir: srcDir,
        enableTelegramPolling: false,
        watchdogIntervalMs: 0,
        schedulerIntervalMs: 0,
        dreamIntervalMs: 0,
      })
      booted.vault.setSecret('BACKUP_CHECK_SECRET', 'secret-survived-restore-99')
      booted.memory.remember({ key: 'fav.editor', category: 'preference', content: 'Prefers minimal zero-dep TypeScript.' })
      await booted.shutdown()

      const exported = exportSovereignBackup({ homeDir: srcDir, outPath: bakPath, passphrase: 'strong-test-password' })
      expect(exported.fileCount).toBeGreaterThanOrEqual(2)

      const restored = importSovereignBackup({ homeDir: dstDir, inPath: bakPath, passphrase: 'strong-test-password' })
      expect(restored.restoredFiles).toBe(exported.fileCount)

      const booted2 = await createNyxOs({
        homeDir: dstDir,
        enableTelegramPolling: false,
        watchdogIntervalMs: 0,
        schedulerIntervalMs: 0,
        dreamIntervalMs: 0,
      })
      try {
        expect(booted2.vault.resolve('BACKUP_CHECK_SECRET')).toBe('secret-survived-restore-99')
        expect(booted2.memory.recall({ query: 'minimal zero-dep TypeScript' }).length).toBeGreaterThanOrEqual(1)
      } finally {
        await booted2.shutdown()
      }

      // Tampering with ciphertext must fail GCM authentication
      const envJson = JSON.parse(readFileSync(bakPath, 'utf8')) as { ciphertext: string }
      const rawBuf = Buffer.from(envJson.ciphertext, 'base64')
      rawBuf[0] = (rawBuf[0] ?? 0) ^ 0xff
      envJson.ciphertext = rawBuf.toString('base64')
      writeFileSync(bakPath, JSON.stringify(envJson), 'utf8')
      expect(() => importSovereignBackup({ homeDir: dstDir, inPath: bakPath, passphrase: 'strong-test-password' })).toThrow()
    } finally {
      rmSync(srcDir, { recursive: true, force: true })
      rmSync(dstDir, { recursive: true, force: true })
    }
  })
})
