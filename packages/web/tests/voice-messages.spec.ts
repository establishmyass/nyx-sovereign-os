import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CredentialsVault, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { NyxVoiceService, SPEECH_MODEL } from '@nyx-os/voice'
import { registerRunRoutes } from '../src/run-routes.ts'
import { registerVoiceRoutes } from '../src/voice-routes.ts'

describe('spoken turn admission', () => {
  let folder: string
  let kernel: NyxKernel
  let vault: CredentialsVault
  let http: NyxHttpServer
  let revision: string
  let loggedIn: boolean
  let enabled: boolean
  let pairing: number
  let botAvailable: boolean
  let occupied: boolean
  const startRun = vi.fn((request: { sessionId: string }) => ({ runId: 'local', sessionId: request.sessionId }))
  const decidePending = vi.fn()
  const set = vi.fn()
  const connected = vi.fn(async () => [{ id: 'desk' }])
  const message = { text: 'yes', sessionId: 'app-with-office--main', timeZone: 'Europe/Paris', spoken: true }
  const post = async (path: string, body: object) => {
    const reply = await fetch(http.baseUrl + path, { method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer fixture' } })
    return { status: reply.status, data: await reply.json() as { ok: boolean, error?: string, voice?: { taskRevision: string } } }
  }
  const send = (body: object) => post('/api/messages', body)
  const fresh = async () => {
    const { data } = await post('/api/voice/access', { start: true })
    expect(data.voice?.taskRevision).toBeTruthy()
    return data.voice!.taskRevision
  }
  beforeEach(async () => {
    vi.clearAllMocks()
    folder = mkdtempSync(join(tmpdir(), 'nyx-spoken-'))
    kernel = new NyxKernel()
    vault = new CredentialsVault({ homeDir: folder, env: {} })
    kernel.provide('vault', vault)
    await kernel.mount(new NyxVoiceService())
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0 })
    loggedIn = enabled = botAvailable = true
    occupied = false
    pairing = 1
    http.setAuthenticator({
      authenticate: ({ bearer }) => bearer === 'fixture' && loggedIn ? { id: 'one', name: 'owner' } : undefined,
      isCurrent: () => loggedIn,
    })
    kernel.provide('computer', { connected, status: () => occupied ? { sessionId: 'app-main' } : undefined })
    kernel.provide('mesh', { listNodes: () => pairing ? [{ id: 'desk', createdAt: pairing }] : [] })
    kernel.provide('abilities', { isOn: (id: string) => id === 'computer-use' && enabled })
    kernel.provide('agent', { startRun, listTeammates: () => botAvailable ? [{ id: 'office' }] : [] })
    kernel.provide('sentinel', { decidePending })
    kernel.provide('settings', { get: () => undefined, set })
    registerRunRoutes(kernel, http, 8192)
    registerVoiceRoutes(kernel, http)
    await http.listen()
    revision = await fresh()
  })
  afterEach(async () => {
    await http.close()
    await kernel.shutdown()
    rmSync(folder, { recursive: true, force: true })
  })

  it('requires a current voice revision for a spoken turn but leaves ordinary messages alone', async () => {
    expect((await send(message)).data.error).toContain('Refresh')
    expect((await send({ ...message, computerId: 'desk' })).status).toBe(409)
    expect(connected).not.toHaveBeenCalled()
    vault.setSecret(SPEECH_MODEL.hear, 'changed-at-runtime')
    expect((await send({ ...message, revision })).status).toBe(409)
    expect(set).not.toHaveBeenCalled()
    expect(startRun).not.toHaveBeenCalled()
    expect((await send({ sessionId: 'app-main', text: 'ordinary text' })).status).toBe(200)
    expect(startRun.mock.calls[0]?.[0]).not.toHaveProperty('spoken')
    expect((await send({ ...message, revision: await fresh() })).status).toBe(200)
    expect(startRun.mock.calls[1]?.[0]).toMatchObject({ teammateId: 'office', spoken: true })
    expect(startRun.mock.calls[1]?.[0]).not.toHaveProperty('revision')
    expect(decidePending).not.toHaveBeenCalled()
  })

  it('pins a typed task to the selected computer even when the text names a different one', async () => {
    const draft = { sessionId: 'app-main', text: 'Open Notes on another computer', computerTask: { id: 'desk', pairedAt: pairing, app: 'Notes' } }
    expect((await send(draft)).status).toBe(200)
    expect(startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: draft.sessionId, durable: false, allowedTools: new Set(['computer']), exactTools: true,
      toolTarget: { tool: 'computer', id: 'desk', app: 'Notes', pairedAt: pairing },
    }))
    expect((await send({ ...draft, spoken: true, revision })).status).toBe(400)
    expect((await send({ ...draft, computerTask: { id: 'desk' } })).status).toBe(400)
    expect((await send({ ...draft, computerTask: { id: 'server-desktop', pairedAt: pairing } })).status).toBe(400)
    pairing++
    expect((await send(draft)).status).toBe(409)
    expect(startRun).toHaveBeenCalledTimes(1)
    expect(decidePending).not.toHaveBeenCalled()
  })

  it('rejects a typed task if the login expires while looking up a computer', async () => {
    const pending = Promise.withResolvers<{ id: string }[]>()
    connected.mockReturnValueOnce(pending.promise)
    const response = send({ sessionId: 'app-main', text: 'Check my notes', computerTask: { id: 'desk', pairedAt: pairing } })
    await vi.waitFor(() => { expect(connected).toHaveBeenCalledOnce() })
    loggedIn = false
    pending.resolve([{ id: 'desk' }])
    expect((await response).status).toBe(401)
    expect(startRun).not.toHaveBeenCalled()
  })

  it('limits a spoken yes to the selected bot and device without answering an approval', async () => {
    expect((await send({ ...message, revision, computerId: 'desk' })).status).toBe(200)
    expect(startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: message.sessionId, teammateId: 'office', message: 'yes', spoken: true, durable: false,
      allowedTools: new Set(['computer']), exactTools: true, toolTarget: { tool: 'computer', id: 'desk' },
    }))
    expect(decidePending).not.toHaveBeenCalled()
  })

  it.each(['service changed', 'signed out', 'unpaired', 'repaired', 'disabled', 'occupied', 'bot removed'])('does not start a turn or change settings if %s during the device lookup', async change => {
    const pending = Promise.withResolvers<{ id: string }[]>()
    connected.mockReturnValueOnce(pending.promise)
    const response = send({ ...message, revision, computerId: 'desk' })
    await vi.waitFor(() => { expect(connected).toHaveBeenCalledOnce() })
    switch (change) {
      case 'service changed':
        expect((await post('/api/nyx/voice', { speakUrl: '', speakModel: 'different' })).status).toBe(200)
        break
      case 'signed out': loggedIn = false; break
      case 'unpaired': pairing = 0; break
      case 'repaired': pairing++; break
      case 'disabled': enabled = false; break
      case 'occupied': occupied = true; break
      case 'bot removed': botAvailable = false; break
    }
    pending.resolve([{ id: 'desk' }])
    expect((await response).status).toBe(change === 'signed out' ? 401 : 409)
    expect(set).not.toHaveBeenCalled()
    expect(startRun).not.toHaveBeenCalled()
    expect(decidePending).not.toHaveBeenCalled()
  })
})
