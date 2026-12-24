import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startDeepSeekStandin, type DeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'
import { SetupStopped, runSetup } from '../src/setup.ts'

describe('nyx setup', () => {
  let homeDir: string
  let standin: DeepSeekStandin
  let env: NodeJS.ProcessEnv

  beforeEach(async () => {
    homeDir = mkdtempSync(join(tmpdir(), 'nyx-setup-'))
    standin = await startDeepSeekStandin({ replies: [] })
    env = { DEEPSEEK_BASE_URL: standin.baseUrl }
  })
  afterEach(async () => {
    await standin.close()
    rmSync(homeDir, { recursive: true, force: true })
  })

  /** Answer the questions line by line, and return all that the screen showed. */
  async function answer(...lines: string[]): Promise<string> {
    const input = new PassThrough()
    const output = new PassThrough()
    const seen: Buffer[] = []
    output.on('data', (part: Buffer) => { seen.push(part) })
    input.end(lines.map(line => `${line}\n`).join(''))
    await runSetup({ homeDir, input, output, env })
    return Buffer.concat(seen).toString('utf8')
  }
  async function withNyx<T>(look: (os: NyxOsInstance) => T): Promise<T> {
    const os = await createNyxOs({ homeDir, workspaceRoot: homeDir, env, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, dreamIntervalMs: 0 })
    try {
      return look(os)
    } finally {
      await os.shutdown()
    }
  }

  it('saves the answers where the app reads and changes them, and never shows the key', async () => {
    const screen = await answer('Luna', 'Joseph', '2', 'standin-key', '7,5', 'https://Nyx.Localhost/', 'y')
    expect(screen).toContain('the key works')
    expect(screen).not.toContain('standin-key')
    expect(readFileSync(join(homeDir, 'vault.enc.json'), 'utf8')).not.toContain('standin-key')
    expect(statSync(join(homeDir, 'vault.enc.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(homeDir, 'settings.json')).mode & 0o777).toBe(0o600)
    await withNyx((os) => {
      expect(os.memory.getPersona()).toMatchObject({ agentName: 'Luna', ownerTitle: 'Joseph', archetype: 'chief-of-staff' })
      expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(7.5)
    })
  })

  it('asks again after an answer that makes no sense', async () => {
    const screen = await answer('sk-0123456789abcdef', 'Nyx', 'x'.repeat(41), 'Joseph', '9', '1', 'has a space', 'refused-key', 'standin-key', 'ten', '-1', '0', 'my server', 'none', 'perhaps', 'y')
    expect(screen).toContain('looks like a key')
    expect(screen).toContain('from 1 to 4')
    expect(screen).toContain('without spaces')
    expect(screen).toContain('refuses this key')
    expect(screen).toContain('type only the name')
    expect(screen).toContain('type y or n')
    await withNyx((os) => {
      expect(os.memory.getPersona()).toMatchObject({ agentName: 'Nyx', ownerTitle: 'Joseph', archetype: 'warm-companion' })
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(0)
    })
  })

  it('takes what was there when the owner only presses Enter', async () => {
    await answer('Luna', 'Joseph', '4', 'standin-key', '3', 'nyx.localhost', '')
    const screen = await answer('', '', '', '', '', '', '')
    expect(screen).toContain('nyx.localhost')
    expect(screen).toContain('the saved one')
    await withNyx((os) => {
      expect(os.memory.getPersona()).toMatchObject({ agentName: 'Luna', ownerTitle: 'Joseph', archetype: 'shadow-operator' })
      expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key')
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(3)
    })
    expect(JSON.parse(readFileSync(join(homeDir, 'settings.json'), 'utf8'))).toMatchObject({ domain: 'nyx.localhost' })
  })

  it('changes nothing when the owner stops before the end or says no', async () => {
    await expect(answer('Luna', 'Joseph', '2', 'standin-key')).rejects.toThrow(SetupStopped)
    await expect(answer('Luna', 'Joseph', '2', 'standin-key', '3', '', 'n')).rejects.toThrow(SetupStopped)
    await withNyx((os) => {
      expect(os.memory.getPersona().agentName).toBe('Nyx')
      expect(os.vault.has('DEEPSEEK_API_KEY')).toBe(false)
      expect(os.router.dailySummary().dailyBudgetUsd).toBe(10)
    })
  })

  it('keeps a key that can\'t be tested right now, and says so', async () => {
    await standin.close()
    expect(await answer('', '', '', 'standin-key', '', '', '')).toContain('isn\'t tested')
    await withNyx((os) => { expect(os.vault.resolve('DEEPSEEK_API_KEY')).toBe('standin-key') })
  })
})
