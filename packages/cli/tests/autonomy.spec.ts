import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SettingsStore } from '@nyx-os/kernel'
import { createNyxOs, type NyxOsInstance, type NyxOsBootOptions } from '../src/index.ts'
import { ApartWorkspace } from './support/apart.ts'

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

  const boot = async (options: NyxOsBootOptions): Promise<void> => {
    os = await createNyxOs({ homeDir: join(folder, 'home'), port: 0, authToken: 'app-token-0123456789', env: {}, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, ...options })
    await os.listen()
    os.kernel.on<{ code: string }>('sentinel:approval-requested', ({ code }) => { asked += 1; setTimeout(() => os.sentinel.decidePending(code, 'trust'), 1) })
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-autonomy-'))
    asked = 0
    await boot({ workspace: new ApartWorkspace(join(folder, 'work')) })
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

  it('keeps every "Never" of the owner, whatever preset they choose, and says which ones', async () => {
    // Two groups of an older version are one today, and the last one has no row in the app.
    settings().set('policy', { messages: 'deny', money: 'deny', files: 'ask', commands: 'allow', home: 'deny', 'own-requests': 'deny' })
    for (const id of ['full-access', 'ask-first', 'turbo']) {
      const { kept } = await post('/api/autonomy/preset', { id })
      expect(kept.map((group: { id: string }) => group.id)).toEqual(['messages', 'money', 'devices', 'own-requests'])
      expect(kept[0].label).toBe('Send mail, messages and posts in your name')
      expect(await choices()).toMatchObject({ messages: 'deny', money: 'deny', devices: 'deny' })
      expect(settings().get('policy')).toMatchObject({ 'own-requests': 'deny' })
    }
    // Everything else follows the preset.
    expect(await choices()).toMatchObject({ tools: 'allow', commands: 'allow' })
  })

  it('changes only what reaches other people with the one choice for that, and leaves the preset as it is', async () => {
    await post('/api/autonomy/preset', { id: 'ask-first' })
    expect(await choices()).toMatchObject({ commands: 'ask', messages: 'ask' })
    await post('/api/nyx/outside-steps', { choice: 'go' })
    expect((await get('/api/autonomy/presets')).active).toBe('ask-first')
    expect(await choices()).toMatchObject({ commands: 'ask', mailbox: 'ask', tools: 'ask', messages: 'allow', sharing: 'allow', accounts: 'allow' })
    await post('/api/nyx/outside-steps', { choice: 'ask' })
    expect(await choices()).toMatchObject({ messages: 'ask', sharing: 'ask', accounts: 'ask' })
    // The next preset counts as a whole again.
    await post('/api/autonomy/preset', { id: 'turbo' })
    expect(await choices()).toMatchObject({ messages: 'allow', accounts: 'ask', commands: 'allow' })
    await post('/api/nyx/outside-steps', { choice: 'ask' })
    expect(await choices()).toMatchObject({ messages: 'ask', commands: 'allow', mailbox: 'allow' })
  })

  it('never lets a command go without a question where nothing keeps it apart, whatever the owner chose before', async () => {
    await os.shutdown()
    await boot({ workspaceRoot: join(folder, 'work') })
    for (const id of ['approve-for-me', 'turbo', 'full-access']) {
      await post('/api/autonomy/preset', { id })
      expect(await choices()).toMatchObject({ commands: 'ask', files: 'ask' })
      // They pressed "for 30 minutes", and that counts for no command either.
      expect(await asks()).toBe(true)
      expect(await asks()).toBe(true)
    }
    settings().set('policy', { commands: 'allow', files: 'allow' })
    expect(await choices()).toMatchObject({ commands: 'ask', files: 'ask' })
    expect((await get('/api/nyx')).policy.filter((group: { mayAlways: boolean }) => !group.mayAlways).map((group: { id: string }) => group.id)).toEqual(['commands', 'files'])
    expect(await asks()).toBe(true)
    await post('/api/nyx/policy', { id: 'commands', choice: 'deny' })
    expect(await choices()).toMatchObject({ commands: 'deny' })
  })

  it.each([
    ['a preset', '/api/autonomy/preset', { id: 'ask-first' }],
    ['one group', '/api/nyx/policy', { id: 'commands', choice: 'ask' }],
    ['all steps that reach other people', '/api/nyx/outside-steps', { choice: 'ask' }],
  ])('asks again after the owner chose %s, also within the 30 minutes', async (_what, path, body) => {
    settings().set('policy', { commands: 'ask' })
    expect(await asks()).toBe(true)
    expect(await asks()).toBe(false)
    expect((await post(path, body)).ok).toBe(true)
    expect(os.sentinel.activeTrustLeases()).toEqual([])
    expect(await asks()).toBe(true)
  })

  it('lets the 30 minutes go on when the owner only allows something more', async () => {
    settings().set('policy', { commands: 'ask' })
    expect(await asks()).toBe(true)
    expect((await post('/api/nyx/policy', { id: 'mailbox', choice: 'allow' })).ok).toBe(true)
    expect(await asks()).toBe(false)
  })
})
