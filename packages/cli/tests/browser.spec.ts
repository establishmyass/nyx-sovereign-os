import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startBrowserStandin, type BrowserStandin } from '../../browser/tests/support/browser-standin.ts'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

const until = async (what: string, check: () => boolean): Promise<void> => {
  for (const end = Date.now() + 8000; !check(); await new Promise(resolve => setTimeout(resolve, 5))) if (Date.now() > end) throw new Error(`Timed out: ${what}`)
}

describe('her browser and the owner', () => {
  let folder: string
  let standin: DeepSeekStandin
  let browser: BrowserStandin | undefined
  let os: NyxOsInstance

  const headers = { authorization: 'Bearer app-token-0123456789' }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object = {}): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()
  const boot = async (replies: StandinReply[] = []): Promise<void> => {
    standin = await startDeepSeekStandin({ replies })
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: folder, port: 0, authToken: 'app-token-0123456789', env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl, NYX_BROWSER_DOOR: join(folder, 'door') }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0 })
    await os.listen()
  }

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-browser-')) })
  afterEach(async () => {
    await os.shutdown()
    await browser?.close()
    browser = undefined
    await standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('keeps a login for a website, and never gives the password out again', async () => {
    await boot()
    const book = os.agent.browser.logins
    const secrets = (id: string): object => book.secrets(id)
    const saved = await post('/api/logins/save', { site: 'https://www.GitHub.com/login', user: ' sam@example.com ', password: 'quiet moon', code: 'jbsw y3dp ehpk 3pxp' })
    expect(saved).toMatchObject({ ok: true, logins: [{ site: 'github.com', user: 'sam@example.com', hasCode: true, isHers: false, alsoAt: [] }] })
    const [{ id }] = saved.logins
    expect(secrets(id)).toEqual({ password: 'quiet moon', code: expect.stringMatching(/^\d{6}$/) })
    for (const answer of [saved, await get('/api/logins')]) expect(JSON.stringify(answer)).not.toMatch(/quiet moon|JBSW/i)
    expect((await fetch(`${os.http.baseUrl}/api/logins`)).status).toBe(401)

    // Without a new password the old one stays, and so does the key.
    expect(await post('/api/logins/save', { id, site: 'github.com', user: 'sam', password: '' })).toMatchObject({ logins: [{ id, user: 'sam', hasCode: true }] })
    expect(secrets(id)).toMatchObject({ password: 'quiet moon' })
    expect(await post('/api/logins/save', { id, site: 'github.com', user: 'sam', password: 'loud sun', code: '' })).toMatchObject({ logins: [{ id, hasCode: false }] })
    expect(secrets(id)).toEqual({ password: 'loud sun', code: undefined })
    // But it doesn't move to another site.
    expect(await post('/api/logins/save', { id, site: 'example.com', user: 'sam', password: '' })).toMatchObject({ ok: false, error: 'For another site, type the password again.' })

    for (const [site, password, code, why] of [['github', 'x', undefined, 'Type the address'], ['ftp://github.com', 'x', undefined, 'Type the address'], ['example.com', '', undefined, 'The password is missing.'], ['example.com', 'x', '123456', 'no key of an authenticator app']]) {
      expect(await post('/api/logins/save', { site, user: '', password, code })).toMatchObject({ ok: false, error: expect.stringContaining(why ?? '') })
    }
    expect(book.list()).toHaveLength(1)
    expect((await post('/api/logins/remove', { id })).logins).toEqual([])
    expect(secrets(id)).toEqual({ password: '', code: undefined })
  })

  it('hands a page over to a phone, takes the owner\'s hand there, and goes on when they are done', async () => {
    browser = await startBrowserStandin(join(folder, 'door'))
    await boot([
      { toolCalls: [{ name: 'browser', arguments: { op: 'open', url: 'https://shop.example/check?from=1' } }] },
      { toolCalls: [{ name: 'browser', arguments: { op: 'hand_over', reason: 'Please show the shop that you are a human.' } }] },
      { content: 'Thanks, I am in.' },
    ])
    expect(await get('/api/browser/frame?width=390&height=560')).toMatchObject({ ok: true, width: 1280 })
    const alerts: object[] = []
    ;(os.web as any).pushHub.openAppLine(undefined, (alert: { data: object }) => { alerts.push(alert.data) })
    const { runId } = await post('/api/messages', { text: 'Look at the shop', sessionId: 's' })
    await until('she hands the page over', () => os.sentinel.pendingApprovals().length === 1)
    const { pending: [question] } = await get('/api/approvals')
    expect(question).toMatchObject({ toolName: 'browser:hand_over', sessionId: 's', reason: 'Please show the shop that you are a human.', detail: 'https://shop.example/check?from=1' })
    // An alert that leads to the page. A yes on the alert itself would say that it's done.
    expect(alerts[0]).toMatchObject({ title: 'Nyx needs you in her browser', url: '/settings?page=browser' })
    expect(alerts[0]).not.toHaveProperty('approvalCode')

    expect(await get('/api/browser/frame?width=390&height=560')).toMatchObject({ ok: true, width: 390, height: 560, url: 'https://shop.example/check?from=1' })
    await post('/api/browser/input', { kind: 'click', x: 100, y: 150 })
    await post('/api/browser/input', { kind: 'text', text: 'hi' })
    await post('/api/browser/input', { kind: 'wheel', x: 5, y: 6, deltaX: 0, deltaY: 120 })
    for (const kind of ['down', 'move', 'up']) await post('/api/browser/input', { kind, x: 50, y: 60 })
    expect(browser.hand).toContainEqual(expect.objectContaining({ type: 'mousePressed', x: 100, y: 150 }))
    expect(browser.hand.filter(item => item.type === 'keyDown').map(item => item.text)).toEqual(['h', 'i'])
    expect(browser.hand).toContainEqual(expect.objectContaining({ type: 'mouseWheel', deltaY: 120 }))
    expect(browser.hand.at(-1)).toMatchObject({ type: 'mouseReleased', x: 50, y: 60 })

    expect(await post('/api/approvals/decide', { code: question.code, decision: 'approve' })).toMatchObject({ decided: true, status: 'approved' })
    await until('she goes on', () => os.agent.getRun(runId)?.status === 'done')
    expect(browser.size()).toEqual({ width: 1280, height: 800 })
  })
})
