import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SettingsStore } from '@nyx-os/kernel'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('how much she may do without asking', () => {
  let folder: string
  let os: NyxOsInstance
  let asked: number

  const headers = { authorization: 'Bearer app-token-0123456789' }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()
  const settings = (): SettingsStore => os.kernel.require<SettingsStore>('settings')
  const choices = async (): Promise<Record<string, string>> => Object.fromEntries((await get('/api/nyx')).policy.map((group: { id: string, choice: string }) => [group.id, group.choice]))
  /** Whether the owner gets a question about this command. They allow it for 30 minutes. */
  const asks = async (): Promise<boolean> => {
    const before = asked
    expect((await os.tools.invoke('bash_exec', { command: 'touch x' }, { sessionId: 's', actor: 'owner' })).ok).toBe(true)
    return asked > before
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-autonomy-'))
    asked = 0
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: join(folder, 'work'), port: 0, authToken: 'app-token-0123456789', env: {}, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    await os.listen()
    os.kernel.on<{ code: string }>('sentinel:approval-requested', ({ code }) => { asked += 1; setTimeout(() => os.sentinel.decidePending(code, 'trust'), 1) })
  })
  afterEach(async () => {
    await os.shutdown()
    rmSync(folder, { recursive: true, force: true })
  })

  it('offers four presets, and each one counts at once', async () => {
    const offer = await get('/api/autonomy/presets')
    expect(offer.active).toBe('ask-first')
    expect(offer.presets.map((preset: { id: string }) => preset.id)).toEqual(['ask-first', 'approve-for-me', 'turbo', 'full-access'])
    expect(await post('/api/autonomy/preset', { id: 'turbo' })).toMatchObject({ ok: true, active: 'turbo', kept: [] })
    expect(await choices()).toMatchObject({ commands: 'allow', messages: 'allow', accounts: 'ask', money: 'ask' })
    expect((await get('/api/autonomy/presets')).active).toBe('turbo')
    expect((await post('/api/autonomy/preset', { id: 'everything' })).ok).toBe(false)
    expect((await get('/api/autonomy/presets')).active).toBe('turbo')
  })

  it('keeps the owner\'s own choices, whatever preset they take, and lets each go back to the preset', async () => {
    // Two groups of an older version are one today, and the last one has no row in the app.
    settings().set('policy', { messages: 'deny', money: 'deny', files: 'ask', commands: 'allow', home: 'deny', 'own-requests': 'deny' })
    for (const id of ['full-access', 'ask-first', 'turbo']) {
      const { kept } = await post('/api/autonomy/preset', { id })
      expect(kept.map((group: { id: string }) => group.id)).toEqual(['commands', 'files', 'messages', 'money', 'devices', 'own-requests'])
      expect(kept[2]).toMatchObject({ label: 'Send mail, messages and posts in your name', choice: 'deny' })
      expect(await choices()).toMatchObject({ messages: 'deny', money: 'deny', devices: 'deny', files: 'ask', commands: 'allow' })
      expect(settings().get('policy')).toMatchObject({ 'own-requests': 'deny' })
    }
    // Everything else follows the preset, and so does a group whose own choice is taken back.
    expect(await choices()).toMatchObject({ tools: 'allow', accounts: 'ask' })
    const files = async (): Promise<unknown> => (await get('/api/autonomy/presets')).groups.find((group: { id: string }) => group.id === 'files')
    expect(await files()).toMatchObject({ choice: 'ask', isOwn: true, usual: 'allow' })
    expect((await post('/api/nyx/policy', { id: 'files', choice: '' })).ok).toBe(true)
    expect(await files()).toMatchObject({ choice: 'allow', isOwn: false })
    expect((await get('/api/autonomy/presets')).groups.some((group: { id: string }) => group.id === 'own-requests')).toBe(false)
    expect((await post('/api/nyx/policy', { id: 'own-requests', choice: '' })).ok).toBe(false)
  })

  it('leaves an owner from before the presets with what they chose, and calls it no preset', async () => {
    settings().set('outsideSteps', 'go')
    expect((await get('/api/autonomy/presets')).active).toBe('')
    expect(await choices()).toMatchObject({ commands: 'ask', messages: 'allow' })
    await post('/api/autonomy/preset', { id: 'ask-first' })
    expect(await choices()).toMatchObject({ messages: 'ask' })
  })

  it.each([
    ['a preset', '/api/autonomy/preset', { id: 'ask-first' }],
    ['one group', '/api/nyx/policy', { id: 'commands', choice: 'ask' }],
    ['to follow the preset again', '/api/nyx/policy', { id: 'commands', choice: '' }],
  ])('asks again after the owner chose %s, also within the 30 minutes', async (_what, path, body) => {
    expect(await asks()).toBe(true)
    expect(await asks()).toBe(false)
    expect((await post(path, body)).ok).toBe(true)
    expect(os.sentinel.activeTrustLeases()).toEqual([])
    expect(await asks()).toBe(true)
  })

  it('lets the 30 minutes go on when the owner only allows something more', async () => {
    expect(await asks()).toBe(true)
    expect((await post('/api/nyx/policy', { id: 'mailbox', choice: 'allow' })).ok).toBe(true)
    expect(await asks()).toBe(false)
  })
})
