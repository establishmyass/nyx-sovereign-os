import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BIN, Outside, type Json } from './outside/support/nyx.ts'

describe('the first start of her program', () => {
  let nyx: Outside
  beforeEach(() => { nyx = new Outside() })
  afterEach(async () => { await nyx.end() })
  const skills = async (): Promise<string[]> => ((await nyx.get('/api/crew')).playbooks as Json[]).map(item => String(item.name))

  it('keeps ready skills in the catalog until picked, and respects deletion across restarts', async () => {
    await nyx.start()
    expect(await skills()).toEqual([])
    expect((await nyx.get('/api/crew')).picks).toHaveLength(8)
    await nyx.post('/api/crew/skill/take', { id: 'trip' })
    expect(await skills()).toEqual(['Plan a trip'])
    await nyx.post('/api/crew/playbook/forget', { id: 'plan-a-trip' })
    await nyx.stop()
    await nyx.start()
    expect(await skills()).toEqual([])
  }, 30_000)

  it('keeps an existing selection intact if its old first start was cut off', async () => {
    await nyx.start()
    await nyx.post('/api/crew/skill/take', { id: 'day' })
    await nyx.stop()
    nyx.forget('readySkillsGiven')
    await nyx.start()
    expect(await skills()).toEqual(['Plan my day'])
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

  it.skipIf(process.platform === 'win32')('says how to go on when Ctrl-C ends the setup while it waits for the model', async () => {
    let release = (): void => undefined
    const model = createServer(() => { release() })
    await new Promise<void>((done) => { model.listen(0, '127.0.0.1', done) })
    const child = spawn(process.execPath, [BIN, 'setup', 'model'], { env: { PATH: process.env.PATH, NYX_HOME: nyx.home, DEEPSEEK_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1` } })
    try {
      let said = ''
      child.stderr.on('data', (part: Buffer) => { said += part.toString() })
      const isAsked = new Promise<void>((done) => { release = done })
      child.stdin.write('1\na-key-that-is-long\n')
      await isAsked
      child.kill('SIGINT')
      expect(await new Promise(done => child.once('close', done))).toBe(130)
      // Nobody has the command `nyx` in this folder.
      expect(said).toContain('Go on at any time with: node packages/cli/dist/bin.js setup')
    } finally {
      child.kill('SIGKILL')
      model.closeAllConnections()
      model.close()
    }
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
