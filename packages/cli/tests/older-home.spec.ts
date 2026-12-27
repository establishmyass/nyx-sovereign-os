import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SettingsStore } from '@nyx-os/kernel'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('a home from before the smart home, tools from templates and the model on the owner\'s computer went', () => {
  let folder: string
  let os: NyxOsInstance

  const boot = async (): Promise<void> => {
    os = await createNyxOs({ homeDir: folder, workspaceRoot: join(folder, 'work'), port: 0, authToken: 'app-token-0123456789', env: { DEEPSEEK_API_KEY: 'a-key', SOVEREIGN_PC_LLM_URL: 'http://127.0.0.1:21434/v1', SOVEREIGN_PC_LLM_MODEL: 'qwen4-32b' }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    await os.listen()
  }
  const headers = { authorization: 'Bearer app-token-0123456789' }
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  /** Write into a database as the version before did. */
  const before = (name: string, sql: string): void => { const db = new DatabaseSync(join(folder, 'state', `${name}.sqlite`)); db.exec(sql); db.close() }

  beforeEach(async () => { folder = mkdtempSync(join(tmpdir(), 'nyx-older-')); await boot() })
  afterEach(async () => { await os.shutdown(); rmSync(folder, { recursive: true, force: true }) })

  it('starts, and her helpers and chats go on with the usual model', async () => {
    const settings = os.kernel.require<SettingsStore>('settings')
    settings.set('abilities', { home: true, 'own-models': true, 'own-tools': true })
    settings.set('policy', { devices: 'allow', home: 'deny', 'own-requests': 'deny' })
    os.vault.setSecret('HOME_ASSISTANT_TOKEN', 'a-token-123')
    os.agent.upsertTeammate({ id: 'ada', name: 'Ada', role: 'companion', personaPrompt: 'You add.' })
    os.agent.openChat('s', 'The garden')
    await os.shutdown()
    before('agent', "UPDATE teammates SET role = 'private-local'; UPDATE sessions SET role = 'private-local', route_override = 'pc-gpu/qwen4-32b'")
    before('router', "UPDATE role_routes SET primary_route = 'pc-gpu/local-model', fallback_route = 'pc-gpu/local-model', priority = 'sovereign-local'")
    before('mesh', `INSERT INTO mesh_nodes (id, name, kind, platform, endpoint, status, last_seen_at, telemetry_json, created_at, updated_at) VALUES ('home-pc', 'Home PC', 'webhook-device', 'windows', 'https://device.local/heartbeat', 'online', 1, '{"gpuAvailable":true,"llmEndpoint":"http://x/v1","llmModels":["qwen4-32b"]}', 1, 1)`)
    await boot()

    expect((await get('/api/crew')).helpers).toMatchObject([{ name: 'Ada', thinks: 'usual' }])
    expect(os.agent.listTeammates()[0]?.role).toBe('companion')
    expect(os.agent.listSessions()).toMatchObject([{ id: 's', role: 'companion' }])
    expect(JSON.stringify(os.agent.listSessions())).not.toContain('pc-gpu')
    expect(JSON.stringify([os.router.listRoleRoutes(), await get('/api/models'), os.router.resolveRolePlan('coordinator')])).not.toMatch(/pc-gpu|private-local|sovereign-local/)
    expect(os.router.resolveRolePlan('coordinator').primaryRoute).toMatch(/^deepseek\//)
    expect((await get('/api/computers')).computers).toEqual([{ id: 'home-pc', name: 'Home PC', platform: 'windows', lastSeenAt: 1, isOnline: false, missing: '', use: null }])
    expect(os.prompts.assemble().runtimeContext).not.toContain('Home PC')
    expect((await get('/api/abilities')).abilities.map((item: { id: string }) => item.id)).not.toEqual(expect.arrayContaining(['home']))
    expect((await get('/api/nyx')).policy.find((item: { id: string }) => item.id === 'devices').choice).toBe('allow')
    expect(os.kernel.require<SettingsStore>('settings').get('policy')).toMatchObject({ 'own-requests': 'deny' })
    expect(os.vault.resolve('HOME_ASSISTANT_TOKEN')).toBe('a-token-123')
  })

  it('tells the owner about a helper that thinks elsewhere now, also when the first start was cut off', async () => {
    os.agent.upsertTeammate({ id: 'ada', name: 'Ada', role: 'companion', personaPrompt: 'You add.' })
    await os.shutdown()
    before('agent', "UPDATE teammates SET role = 'private-local'")
    const set = vi.spyOn(Object.getPrototypeOf(os.kernel.require<SettingsStore>('settings')) as SettingsStore, 'set').mockImplementation(() => { throw new Error('The power went.') })
    await expect(boot()).rejects.toThrow('The power went.')
    set.mockRestore()
    await boot()
    expect((await get('/api/setup/notice')).notice).toMatchObject({ kind: 'moved-helpers', words: 'Ada' })
    expect((await get('/api/crew')).helpers).toMatchObject([{ name: 'Ada', thinks: 'usual' }])
  })

  it('tells the owner once which tools and helpers changed, and keeps the tools for a way back', async () => {
    os.agent.upsertTeammate({ id: 'ada', name: 'Ada', role: 'companion', personaPrompt: 'You add.' })
    expect((await get('/api/setup/notice')).notice?.kind).not.toBe('stopped-tools')
    await os.shutdown()
    before('agent', "UPDATE teammates SET role = 'private-local'")
    before('forge', `
      CREATE TABLE forged_tools (name TEXT PRIMARY KEY, description TEXT NOT NULL, kind TEXT NOT NULL, parameters_json TEXT NOT NULL, spec_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO forged_tools VALUES
        ('custom_disk_space', 'How full the disk is', 'shell-template', '{}', '{"command":"df -h"}', 1, 1, 1),
        ('custom_morning_train', 'When the next train leaves', 'http-json', '{}', '{"method":"GET","url":"https://trains.example/next"}', 1, 1, 1),
        ('custom_old', 'Was off already', 'shell-template', '{}', '{"command":"date"}', 0, 1, 1);`)
    await boot()

    expect(os.tools.listAll().filter(({ name }) => /^(?:custom|forge)_/.test(name))).toEqual([])
    const { notice } = await get('/api/setup/notice')
    expect(notice).toMatchObject({ kind: 'stopped-tools', words: 'Disk space, Morning train' })
    expect(notice.tools).toEqual([{ name: 'Disk space', about: 'How full the disk is', does: 'df -h' }, { name: 'Morning train', about: 'When the next train leaves', does: 'GET https://trains.example/next' }])
    await post('/api/setup/hide', { kind: 'stopped-tools' })
    expect((await get('/api/setup/notice')).notice).toMatchObject({ kind: 'moved-helpers', words: 'Ada' })
    await post('/api/setup/hide', { kind: 'moved-helpers' })
    const last = (await get('/api/setup/notice')).notice
    await os.shutdown()
    await boot()
    expect((await get('/api/setup/notice')).notice).toEqual(last)
    expect(last?.kind).toBe('open')
    const db = new DatabaseSync(join(folder, 'state', 'forge.sqlite'))
    expect(db.prepare('SELECT count(*) AS n FROM forged_tools WHERE enabled = 1').get()).toEqual({ n: 2 })
    db.close()
  })
})
