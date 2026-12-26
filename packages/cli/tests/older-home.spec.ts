import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SettingsStore } from '@nyx-os/kernel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

describe('a home from before the smart home and the model on the owner\'s computer went', () => {
  let folder: string
  let os: NyxOsInstance

  const boot = async (): Promise<void> => {
    os = await createNyxOs({ homeDir: folder, workspaceRoot: join(folder, 'work'), port: 0, authToken: 'app-token-0123456789', env: { DEEPSEEK_API_KEY: 'a-key', SOVEREIGN_PC_LLM_URL: 'http://127.0.0.1:21434/v1', SOVEREIGN_PC_LLM_MODEL: 'qwen4-32b' }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    await os.listen()
  }
  const headers = { authorization: 'Bearer app-token-0123456789' }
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
    expect((await get('/api/computers')).computers).toEqual([{ id: 'home-pc', name: 'Home PC', platform: 'windows', lastSeenAt: 1, isOnline: false }])
    expect(os.prompts.assemble().runtimeContext).not.toContain('Home PC')
    expect((await get('/api/abilities')).abilities.map((item: { id: string }) => item.id)).not.toEqual(expect.arrayContaining(['home']))
    expect((await get('/api/nyx')).policy.find((item: { id: string }) => item.id === 'devices').choice).toBe('allow')
    expect(os.kernel.require<SettingsStore>('settings').get('policy')).toMatchObject({ 'own-requests': 'deny' })
    expect(os.vault.resolve('HOME_ASSISTANT_TOKEN')).toBe('a-token-123')
  })
})
