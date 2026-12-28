import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsStore, routeNeedsReview, scopeOf, scopedEgressPort, setScopedRoute } from '../src/index.ts'

describe('dedicated browser and coding routes', () => {
  let folder: string
  let server: Server
  let path: string
  let settings: SettingsStore
  let actual: { port: number, via: string }
  let reply: 'ok' | 'interrupted' | 'rejected'
  const before = async (): Promise<void> => {}
  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-binding-'))
    path = join(folder, 'settings.json')
    settings = new SettingsStore(path)
    const socket = join(folder, 'router.sock')
    vi.stubEnv('NYX_EGRESS', 'http://door-app:3128')
    vi.stubEnv('NYX_EGRESS_SOCKET', socket)
    actual = { port: 0, via: '' }
    reply = 'ok'
    server = createServer(async (req, res) => {
      if (req.url === '/status') { res.end(JSON.stringify({ proxies: [{ name: 'office' }] })); return }
      if (req.method === 'PUT') {
        let body = ''
        for await (const chunk of req) body += String(chunk)
        if (reply === 'rejected') { res.writeHead(400).end('{"error":"invalid profile"}'); return }
        actual = { port: 18142, via: String(JSON.parse(body).via) }
        if (reply === 'interrupted') { res.destroy(); return }
      }
      res.end(JSON.stringify(actual))
    })
    await new Promise<void>(resolve => server.listen(socket, resolve))
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(folder, { recursive: true, force: true })
  })

  it('keeps namespaced assignments after a restart and refuses missing or inconsistent routes', async () => {
    expect(scopeOf('browser', 'codex')).not.toBe(scopeOf('workspace', 'codex'))
    expect(scopeOf('browser', '')).not.toBe(scopeOf('browser', 'nyx'))
    await setScopedRoute('browser', 'codex', 'market', settings, before, { name: 'market', password: 'upstream-only' })
    expect(readFileSync(path, 'utf8')).not.toContain('upstream-only')
    const restored = new SettingsStore(path)
    const port = (): Promise<number> => scopedEgressPort('browser', 'codex', restored)
    expect(await port()).toBe(18142)
    for (const route of [{ via: 'market', port: 3128 }, { via: 'other', port: 18142 }, { via: '', port: 0 }]) {
      actual = route
      await expect(port()).rejects.toThrow('verified')
    }
    vi.stubEnv('NYX_EGRESS', undefined)
    vi.stubEnv('NYX_EGRESS_SOCKET', undefined)
    await expect(port()).rejects.toThrow('unavailable')
    expect(await scopedEgressPort('workspace', 'codex', restored)).toBe(0)
  })

  it('blocks concurrent opens, rolls back rejected inputs and requires confirmation after an uncertain commit', async () => {
    const start = vi.fn(before)
    await expect(setScopedRoute('browser', 'ada', 'missing', settings, start)).rejects.toThrow('existing')
    expect(start).not.toHaveBeenCalled()
    const port = (): Promise<number> => scopedEgressPort('browser', 'ada', settings)
    await setScopedRoute('browser', 'ada', 'office', settings, async () => {
      await expect(port()).rejects.toThrow('changed')
      await expect(setScopedRoute('browser', 'ada', 'stop', settings, before)).rejects.toThrow('progress')
    })
    reply = 'rejected'
    await expect(setScopedRoute('browser', 'ada', 'stop', settings, before)).rejects.toThrow('invalid profile')
    expect(await port()).toBe(18142)
    reply = 'interrupted'
    await expect(setScopedRoute('browser', 'ada', '', settings, before)).rejects.toThrow()
    settings = new SettingsStore(path)
    expect(routeNeedsReview('browser', 'ada', '', settings)).toBe(true)
    await expect(port()).rejects.toThrow('confirmation')
    reply = 'ok'
    await setScopedRoute('browser', 'ada', '', settings, before)
    expect(routeNeedsReview('browser', 'ada', '', settings)).toBe(false)
    expect(await port()).toBe(18142)
  })
})
