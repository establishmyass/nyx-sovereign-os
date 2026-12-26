import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Outside, type Json } from './outside/support/nyx.ts'

describe('the first start of her program', () => {
  let nyx: Outside
  beforeEach(() => { nyx = new Outside() })
  afterEach(async () => { await nyx.end() })
  const skills = async (): Promise<string[]> => ((await nyx.get('/api/crew')).playbooks as Json[]).map(item => String(item.name))

  it('brings the ready skills once, and never brings back one that the owner deleted', async () => {
    await nyx.start()
    expect(await skills()).toHaveLength(8)
    await nyx.post('/api/crew/playbook/forget', { id: 'plan-a-trip' })
    await nyx.stop()
    await nyx.start()
    expect(await skills()).toHaveLength(7)
    expect(await skills()).not.toContain('Plan a trip')
  }, 30_000)

  it('leaves the skills of a home alone that was in use before', async () => {
    await nyx.start()
    for (const { id } of (await nyx.get('/api/crew')).playbooks as Json[]) await nyx.post('/api/crew/playbook/forget', { id })
    await nyx.talk('Hello')
    await nyx.stop()
    nyx.forget('readySkillsGiven')
    await nyx.start()
    expect(await skills()).toEqual([])
  }, 30_000)

  it('has no limit from the settings that an older setup wrote, and prints no key', async () => {
    nyx.env = { SOVEREIGN_DAILY_BUDGET_USD: '10', NYX_AUTH_TOKEN: 'a-key-from-an-older-setup' }
    await nyx.start()
    expect((await nyx.get('/api/nyx')).models.dailyLimitUsd).toBe(0)
    expect(nyx.said).not.toMatch(/token|setup#/)
  }, 30_000)

  it('leads somebody who lost everything back in: reset, and then the setup, but not while she runs', async () => {
    await nyx.start()
    expect(nyx.run('setup', 'password')).toMatchObject({ code: 1, out: expect.stringContaining('Stop her first') })
    expect(nyx.run('auth', 'reset', '--yes').out).toContain('nyx setup')
    expect((await nyx.call('/api/nyx')).status).toBe(401)
    expect((await nyx.call('/api/nyx', { token: 'a-key-from-an-older-setup' })).status).toBe(401)
    expect(nyx.run('setup', '--check')).toMatchObject({ code: 1, out: 'Missing: a domain, a password\n' })
    await nyx.stop()
    expect(nyx.run('setup', 'domain', 'nyx.example.org')).toMatchObject({ code: 0 })
    expect(nyx.run('address').out).toBe('https://nyx.example.org\n')
    expect(nyx.run('setup', '--check').out).toBe('Missing: a password\n')
  }, 30_000)
})
