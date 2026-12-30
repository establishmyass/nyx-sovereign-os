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

  it.each([true, false])('applies the selected mode to ordinary workspace edits, isolated=%s', async separate => {
    if (!separate) {
      await os.shutdown()
      await boot({ workspaceRoot: join(folder, 'work') })
    }
    const write = () => os.tools.invoke('fs_write', { path: 'note.txt', content: 'ready' }, { actor: 'owner', sessionId: 'editing' })
    for (const id of ['ask-first', 'approve-for-me', 'turbo', 'full-access']) {
      await post('/api/autonomy/preset', { id })
      const before = asked
      expect((await write()).ok, id).toBe(true)
      expect(asked - before, id).toBe(id === 'ask-first' ? 1 : 0)
    }
    await post('/api/nyx/policy', { id: 'commands', choice: 'deny' })
    expect((await write()).ok).toBe(false)
    expect((await get('/api/nyx')).approvalMode).toBe('Full access')
    const kept = (await post('/api/autonomy/preset', { id: 'turbo' })).kept
    expect(kept.find((item: { id: string }) => item.id === 'commands')).toMatchObject({ choice: 'deny' })
    expect((await write()).ok).toBe(false)
  })

  it('offers four presets, and each one counts at once', async () => {
    const offer = await get('/api/autonomy/presets')
    // Nobody chose one, and in a dedicated workspace she may do more than with any that asks first.
    expect(offer.active).toBe('')
    expect(offer.presets.map((preset: { id: string }) => preset.id)).toEqual(['ask-first', 'approve-for-me', 'turbo', 'full-access'])
    expect(await post('/api/autonomy/preset', { id: 'turbo' })).toMatchObject({ ok: true, active: 'turbo', kept: [] })
    expect(await choices()).toMatchObject({ commands: 'allow', messages: 'allow', accounts: 'ask', money: 'ask' })
    expect((await get('/api/autonomy/presets')).active).toBe('turbo')
    expect((await post('/api/autonomy/preset', { id: 'everything' })).ok).toBe(false)
    expect((await get('/api/autonomy/presets')).active).toBe('turbo')
  })

  it('keeps the owner\'s own choices, whatever preset they take, and lets each go back to the preset', async () => {
    // Two groups of an older version are one today, and the last one has no row in the app.
    settings().set('policy', { messages: 'deny', money: 'deny', mailbox: 'ask', commands: 'allow', home: 'deny', 'own-requests': 'deny' })
    for (const id of ['full-access', 'ask-first', 'turbo']) {
      const { kept } = await post('/api/autonomy/preset', { id })
      expect(kept.map((group: { id: string }) => group.id)).toEqual(['commands', 'messages', 'money', 'mailbox', 'devices', 'own-requests'])
      expect(kept[1]).toMatchObject({ label: 'Send mail, messages and posts in your name', choice: 'deny' })
      expect(await choices()).toMatchObject({ messages: 'deny', money: 'deny', devices: 'deny', mailbox: 'ask', commands: 'allow' })
      expect(settings().get('policy')).toMatchObject({ 'own-requests': 'deny' })
    }
    // Everything else follows the preset, and so does a group whose own choice is taken back.
    expect(await choices()).toMatchObject({ tools: 'allow', accounts: 'ask' })
    const mailbox = async (): Promise<unknown> => (await get('/api/autonomy/presets')).groups.find((group: { id: string }) => group.id === 'mailbox')
    expect(await mailbox()).toMatchObject({ choice: 'ask', isOwn: true, usual: 'allow' })
    expect((await post('/api/nyx/policy', { id: 'mailbox', choice: '' })).ok).toBe(true)
    expect(await mailbox()).toMatchObject({ choice: 'allow', isOwn: false })
    expect((await get('/api/autonomy/presets')).groups.some((group: { id: string }) => group.id === 'own-requests')).toBe(false)
    expect((await post('/api/nyx/policy', { id: 'own-requests', choice: '' })).ok).toBe(false)
  })

  it('shows the actual payment rule even for an older always-allow choice', async () => {
    settings().set('policy', { money: 'allow' })
    expect(await choices()).toMatchObject({ money: 'ask' })
    const offer = await get('/api/autonomy/presets')
    expect(offer.groups.find(({ id }: { id: string }) => id === 'money')).toMatchObject({ mayAlways: false, choice: 'ask' })
    const { kept } = await post('/api/autonomy/preset', { id: 'turbo' })
    expect(kept).toMatchObject([{ id: 'money', choice: 'ask' }])
    expect((await post('/api/nyx/policy', { id: 'money', choice: 'allow' })).ok).toBe(false)
    expect((await post('/api/nyx/policy', { id: 'money', choice: 'deny' })).ok).toBe(true)
    expect(await choices()).toMatchObject({ money: 'deny' })
  })

  it('leaves an owner from before the presets with what they chose, and calls it no preset', async () => {
    settings().set('outsideSteps', 'go')
    expect((await get('/api/autonomy/presets')).active).toBe('')
    expect(await choices()).toMatchObject({ tools: 'ask', messages: 'allow' })
    await post('/api/autonomy/preset', { id: 'ask-first' })
    expect(await choices()).toMatchObject({ messages: 'ask' })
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
    expect((await get('/api/nyx')).policy.filter((group: { mayAlways: boolean }) => !group.mayAlways).map((group: { id: string }) => group.id)).toEqual(['commands', 'files', 'money'])
    expect(await asks()).toBe(true)
    await post('/api/nyx/policy', { id: 'commands', choice: 'deny' })
    expect(await choices()).toMatchObject({ commands: 'deny' })
  })

  it.each([
    ['a preset', '/api/autonomy/preset', { id: 'ask-first' }],
    ['one group', '/api/nyx/policy', { id: 'commands', choice: 'ask' }],
    ['to follow the preset again', '/api/nyx/policy', { id: 'commands', choice: '' }],
  ])('asks again after the owner chose %s, also within the 30 minutes', async (_what, path, body) => {
    settings().set('autonomyPreset', 'ask-first')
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
