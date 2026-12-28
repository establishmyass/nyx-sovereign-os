import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { NyxKernel } from '@nyx-os/kernel'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startDeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs } from '../src/index.ts'
import { beginInstallTiming, installTimingLine, watchInstallTiming } from '../src/install-timing.ts'
import { runSetup } from '../src/setup.ts'

const installer = readFileSync(resolve(import.meta.dirname, '../../../install.sh'), 'utf8')
const helpers = installer.slice(0, installer.lastIndexOf('\nnyx_main\n'))
function startClock(): string {
  const result = spawnSync('bash', ['-c', helpers + '\nnyx_install_clock'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } })
  expect(result.status).toBe(0)
  expect(result.stdout).toMatch(/^\d{13}:\d+$/)
  return result.stdout
}

describe.skipIf(process.platform !== 'linux')('local installation timing', () => {
  let home: string
  let path: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'nyx-time-'))
    path = join(home, '.install-timing.json')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  })

  function setup(installClock?: string) {
    return runSetup({
      homeDir: home, env: { NYX_DOMAIN_IN_APP: 'true', NYX_INSTALL_CLOCK: 'forged' }, firstInstall: true,
      part: 'domain', value: 'private-install.example.test', input: new PassThrough(), output: new PassThrough(),
      ...(installClock ? { installClock } : {}),
    })
  }

  it('times a complete HTTP app reply using the installer clock and a loopback model only', async () => {
    const start = startClock()
    await setup(start)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const pending = readFileSync(path, 'utf8')
    expect(JSON.parse(pending)).toEqual({ firstAppReply: start })
    expect(installTimingLine(home)).toBeUndefined()
    const provider = await startDeepSeekStandin({ replies: request => {
      const question = String(request.messages.at(-1)?.content)
      if (question.includes('Fail this run')) return { status: 400, errorMessage: 'Failed.' }
      if (question.includes('Private request')) return { content: 'A private answer.', chunkSize: 2, chunkDelayMs: 12 }
      return { content: 'Ready.' }
    } })
    const token = 'local-only-123456789'
    const localFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (new URL(url instanceof Request ? url.url : String(url)).hostname !== '127.0.0.1') throw new Error('Expected a loopback request')
      return localFetch(url, init)
    })
    const os = await createNyxOs({
      homeDir: home, workspaceRoot: join(home, 'work'), port: 0, authToken: token,
      env: { DEEPSEEK_BASE_URL: provider.baseUrl, DEEPSEEK_API_KEY: 'standin-key' },
      enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0,
    })
    try {
      await os.listen()
      await os.llm.complete({ route: 'deepseek/deepseek-flash', messages: [{ role: 'user', content: 'Setup check' }] })
      await os.agent.chat({ sessionId: 'scheduled', actor: 'scheduler', message: 'A job' })
      await expect(os.agent.chat({ sessionId: 'failed', actor: 'web-app:owner', message: 'Fail this run' })).rejects.toThrow()
      expect(readFileSync(path, 'utf8')).toBe(pending)
      const headers = { authorization: 'Bearer ' + token }
      const sent = await fetch(os.http.baseUrl + '/api/messages', {
        method: 'POST', headers, body: JSON.stringify({ text: 'Private request', clientKey: 'private-identifier' }),
      })
      expect(sent.status).toBe(200)
      const { runId } = await sent.json() as { runId: string }
      const stream = await fetch(os.http.baseUrl + '/api/runs/stream?id=' + encodeURIComponent(runId), { headers })
      const events = await stream.text()
      expect(events).toContain('"status":"done"')
      expect(events).not.toMatch(/firstAppReply|private-app-reply|install-clock/)
      const completed = readFileSync(path, 'utf8')
      const { firstAppReply } = JSON.parse(completed)
      expect(JSON.parse(completed)).toEqual({ firstAppReply: expect.any(Number) })
      expect(firstAppReply).toBeGreaterThan(50)
      expect(Math.abs((Date.now() - Number(start.split(':')[0])) - firstAppReply)).toBeLessThan(2000)
      expect(installTimingLine(home)).toBe(`Installation to first app reply: ${firstAppReply} ms (within 10 minutes)`)
      await os.agent.chat({ actor: 'web-app:owner', message: 'Again' })
      expect(readFileSync(path, 'utf8')).toBe(completed)
      expect(JSON.stringify(provider.requests)).not.toContain(start)
    } finally {
      await os.shutdown()
      await provider.close()
    }
    const saved = readFileSync(path, 'utf8')
    await setup(startClock())
    expect(readFileSync(path, 'utf8')).toBe(saved)
  })

  it('ignores a missing or damaged record, and never starts measuring an existing home', async () => {
    expect(installTimingLine(home)).toBeUndefined()
    await setup()
    await setup(startClock())
    expect(existsSync(path)).toBe(false)
    writeFileSync(path, '{broken', { mode: 0o600 })
    beginInstallTiming(home, startClock())
    expect(installTimingLine(home)).toBeUndefined()
    expect(readFileSync(path, 'utf8')).toBe('{broken')
  })

  it('rejects future, malformed and divergent clocks and discards a timer when wall time changes', () => {
    const start = startClock()
    for (const invalid of ['bad', '9999999999999:000', start + 'extra', String(Date.now() - 3600_000) + ':' + start.split(':')[1]]) {
      beginInstallTiming(home, invalid)
      expect(existsSync(path)).toBe(false)
    }
    beginInstallTiming(home, start)
    const kernel = new NyxKernel()
    const off = watchInstallTiming(kernel, home)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600_000)
    kernel.emit('agent:private-app-reply', undefined)
    vi.restoreAllMocks()
    kernel.emit('agent:private-app-reply', undefined)
    off()
    expect(installTimingLine(home)).toBeUndefined()
    expect(readFileSync(path, 'utf8')).not.toContain(start)
  })

  it.each([600_000, 600_010])('reports the ten-minute boundary for %d ms without exposing any other fields', ms => {
    writeFileSync(path, JSON.stringify({ firstAppReply: ms, extra: 'private' }), { mode: 0o600 })
    expect(installTimingLine(home)).toBe(`Installation to first app reply: ${ms} ms (${ms === 600_000 ? 'within' : 'over'} 10 minutes)`)
  })
})
