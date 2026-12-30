import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// The owner's side, as it runs in the desktop app. Only the system below it is a stand-in.
import { connectComputer, pair } from '../../../apps/desktop/src/computer/computer.js'
import { openDoor } from '../../../apps/desktop/src/computer/door.js'
import { StandinDriver } from '../../../apps/desktop/tests/support/standin-driver.js'
import { startDeepSeekStandin, type DeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

type Computer = ReturnType<typeof connectComputer>
interface Row { id: string, pairedAt?: number, name: string, isOnline: boolean, missing: string, use: { sessionId: string, apps: string[], until: number, isWithOwner: boolean } | null }

describe('her hand on the owner\'s computer', () => {
  let homeDir: string
  let model: DeepSeekStandin
  let os: NyxOsInstance
  let driver: StandinDriver
  let computer: Computer | undefined
  let asked: string[]
  let states: string[]
  let replies: object[]
  const token = 'app-token-0123456789'

  beforeEach(async () => {
    homeDir = mkdtempSync(join(tmpdir(), 'nyx-hand-'))
    ;[asked, states, replies, computer] = [[], [], [], undefined]
    model = await startDeepSeekStandin({ replies: () => replies.shift() ?? { content: 'Done.' } })
    os = await createNyxOs({ homeDir, workspaceRoot: homeDir, port: 0, authToken: token, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl } })
    await os.listen()
    os.kernel.on<{ code: string, reason: string }>('sentinel:approval-requested', ({ code, reason }) => { asked.push(reason); setTimeout(() => os.sentinel.decidePending(code, 'approve'), 1) })
    driver = new StandinDriver()
  })
  afterEach(async () => {
    await computer?.close()
    await os.shutdown()
    await model.close()
    rmSync(homeDir, { recursive: true, force: true })
  })

  const post = async (path: string, body: object = {}): Promise<Record<string, unknown>> => (await fetch(os.http.baseUrl + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<Record<string, unknown>>
  const rows = async (): Promise<Row[]> => (await (await fetch(`${os.http.baseUrl}/api/computers`, { headers: { authorization: `Bearer ${token}` } })).json() as { computers: Row[] }).computers
  const dial = (pairing: { id: string, key: string }): Computer => connectComputer({ driver, server: os.http.baseUrl, platform: 'linux', waitMs: 20, onState: (state: string) => { states.push(state) }, ...pairing })
  const connect = async (): Promise<{ id: string, key: string }> => {
    const { code } = await post('/api/computers/pair')
    const pairing = await pair(os.http.baseUrl, String(code), 'computer-1')
    computer = dial(pairing)
    await expect.poll(async () => (await rows())[0]).toMatchObject({ isOnline: true, missing: '' })
    return pairing
  }
  const use = async (args: object): Promise<{ ok: boolean, output: string }> => os.tools.invoke('computer', args as Record<string, unknown>, { sessionId: 'talk', actor: 'nyx' })
  const begin = (): ReturnType<typeof use> => use({ op: 'open', computer: 'computer-1', apps: ['Notes'], minutes: 5, reason: 'The list' })
  const screen = (): number => os.computer.peek('talk')?.screen?.n ?? 0

  it('tracks only the requested desktop and revokes an unused code when the dialog closes', async () => {
    const first = await post('/api/computers/pair')
    const second = await post('/api/computers/pair')
    const status = async (receipt: unknown, cancel = false): Promise<object> => post('/api/computers/pairing', { receipt, cancel })
    expect(first.receipt).toMatch(/^[a-f0-9]{32}$/)
    expect(await status(first.receipt)).toEqual({ ok: true, status: 'waiting' })
    expect(await status(first.code)).toEqual({ ok: true, status: 'expired' })
    expect((await fetch(os.http.baseUrl + '/api/computers/pairing', { method: 'POST', body: JSON.stringify({ receipt: first.receipt, cancel: true }) })).status).toBe(401)
    const paired = await pair(os.http.baseUrl, String(first.code), 'computer-1')
    expect(await status(first.receipt)).toEqual({ ok: true, status: 'paired', id: 'computer-1' })
    await expect(pair(os.http.baseUrl, String(first.code), 'repeated')).rejects.toThrow('These digits are wrong or too old.')
    expect(await status(second.receipt)).toEqual({ ok: true, status: 'waiting' })
    await status(second.receipt, true)
    await expect(pair(os.http.baseUrl, String(second.code), 'late')).rejects.toThrow('These digits are wrong or too old.')
    await status(first.receipt, true)
    computer = dial(paired)
    await expect.poll(async () => (await rows())[0]).toMatchObject({ id: 'computer-1', isOnline: true })
  })

  it('goes from six digits to a press on the owner\'s screen', async () => {
    expect((await use({ op: 'list' })).output).toContain('"Computer use" is switched off')
    await expect(pair(os.http.baseUrl, '000000', 'computer-1')).rejects.toThrow('These digits are wrong or too old.')
    const { code } = await post('/api/computers/pair')
    expect((await use({ op: 'list' })).output).toContain('"Computer use" is switched off')
    const pairing = await pair(os.http.baseUrl, ` ${String(code).slice(0, 3)} ${String(code).slice(3)}`, 'computer-1')
    expect((await use({ op: 'list' })).output).toContain('The owner connects one in the app under Settings, Computers.')
    computer = dial(pairing)
    await expect.poll(async () => (await rows())[0]?.isOnline).toBe(true)
    expect(states).toEqual(['connected'])

    expect((await use({ op: 'list' })).output).toContain('"apps":["Notes","Mail","Bank"]')
    expect((await begin()).output).toContain('[b1 button \\"Bold\\"]')
    expect(asked).toEqual([expect.stringMatching(/^Nyx wants to use Notes on /)])
    expect((await rows())[0]?.use).toMatchObject({ sessionId: 'talk', apps: ['Notes'], isWithOwner: false })
    expect(JSON.parse((await use({ op: 'press', target: 'b1', screen: screen() })).output.replace(/^<<<.*>>>$/gm, ''))).toMatchObject({ result: 'done' })
    expect(driver.did).toMatchObject([{ do: 'press', thing: { key: 'bold' } }])
    const { raw } = await os.tools.invoke('computer', { op: 'look', picture: true }, { sessionId: 'talk', actor: 'nyx' }) as { raw: { __nyxAttachments: { mimeType: string, dataBase64: string }[] } }
    expect(Buffer.from(raw.__nyxAttachments[0]?.dataBase64 ?? '', 'base64').subarray(1, 4).toString()).toBe('PNG')
    expect((await use({ op: 'look', picture: true })).output).toContain('Nothing changed since the last picture.')
    await use({ op: 'close' })
    await expect.poll(() => driver.listeners).toBe(0)
    expect((await rows())[0]?.use).toBeNull()
  })

  it('shows apps for the selected pairing and stops live control when its permission is denied', async () => {
    await connect()
    const pc = (await rows())[0]
    const choice = { id: pc?.id, pairedAt: pc?.pairedAt }
    expect(await post('/api/computers/apps', choice)).toMatchObject({ apps: ['Notes', 'Mail', 'Bank'] })
    expect(await post('/api/computers/apps', { ...choice, pairedAt: 1 })).toMatchObject({ ok: false })
    expect((await begin()).ok).toBe(true)
    expect(await post('/api/nyx/policy', { id: 'devices', choice: 'deny' })).toMatchObject({ ok: true })
    await expect.poll(() => driver.listeners).toBe(0)
    expect((await rows())[0]?.use).toBeNull()
    expect(await post('/api/computers/apps', choice)).toMatchObject({ ok: false })
  })

  it('lets in only a computer with its own key, and forgets one that the owner removes', async () => {
    const pairing = await connect()
    const other = dial({ ...pairing, key: 'x'.repeat(43) })
    await expect.poll(() => states.at(-1)).toBe('removed')
    await other.close()
    await begin()
    await post('/api/computers/remove', { id: pairing.id })
    await expect.poll(() => computer?.state).toBe('removed')
    expect([driver.listeners, await rows()]).toEqual([0, []])
    const again = dial(pairing)
    await expect.poll(() => again.state).toBe('removed')
    await again.close()
  })

  it('hears when the owner takes the mouse there, and gets it back only from them', async () => {
    await connect()
    await begin()
    driver.ears?.hand({ kind: 'press' })
    await expect.poll(async () => (await rows())[0]?.use?.isWithOwner).toBe(true)
    expect((await use({ op: 'press', target: 'b1', screen: 1 })).output).toContain('The owner has mouse and keyboard right now.')
    expect(await post('/api/computers/hands', { id: 'computer-1', to: 'her' })).toEqual({ ok: true })
    expect((await use({ op: 'look' })).ok).toBe(true)
    expect(await post('/api/computers/hands', { id: 'computer-1', to: 'owner' })).toEqual({ ok: true })
    expect(computer?.desk.hands).toBe('owner')
    // At the computer itself they can give it back too.
    computer?.desk.giveBack()
    await expect.poll(async () => (await rows())[0]?.use?.isWithOwner).toBe(false)
    expect(await post('/api/computers/hands', { id: 'nowhere', to: 'owner' })).toMatchObject({ ok: false, error: 'This computer isn\'t open.' })
  })

  it.each([['with the button in the app', async (): Promise<void> => { await post('/api/computers/stop', { id: 'computer-1' }) }], ['with Escape twice at the computer', async (): Promise<void> => { for (let i = 0; i < 2; i += 1) driver.ears?.hand({ kind: 'key', isEscape: true }) }], ['with the button in the chat', async (): Promise<void> => { os.agent.abortSession('talk') }]])('stops her answer and the session %s', async (_how, stop) => {
    await connect()
    await begin()
    // She waits for the computer, in the middle of an answer.
    let isWaiting = false
    driver.look = () => { isWaiting = true; return new Promise(() => undefined) }
    replies.push({ toolCalls: [{ name: 'computer', arguments: { op: 'look' } }] })
    const { runId } = os.agent.startRun({ message: 'Look at my list.', sessionId: 'talk', actor: 'web-app:owner' })
    await expect.poll(() => isWaiting, { timeout: 5000 }).toBe(true)
    await stop()
    await expect.poll(() => os.agent.getRun(runId)?.status).toBe('stopped')
    await expect.poll(() => [driver.listeners, os.computer.list().length]).toEqual([0, 0])
    expect(computer?.state).toBe('connected')
  })

  it('ends the session when the line breaks, and dials again by itself', async () => {
    await connect()
    await begin()
    // As a proxy on the way does it, or a server that starts again.
    for (const line of (os.http as unknown as { lines: Set<{ close(code: number): void }> }).lines) line.close(1001)
    await expect.poll(() => [driver.listeners, os.computer.list().length]).toEqual([0, 0])
    await expect.poll(() => states).toEqual(['connected', 'away', 'connected'])
    expect((await begin()).ok).toBe(true)
  })

  it('says what the owner has to allow there first', async () => {
    driver.lacks = 'Allow Nyx under Privacy, Accessibility.'
    const { code } = await post('/api/computers/pair')
    computer = connectComputer({ driver, server: os.http.baseUrl, platform: 'linux', beatMs: 20, ...await pair(os.http.baseUrl, String(code), 'computer-1') })
    await expect.poll(async () => (await rows())[0]?.missing).toBe('Allow Nyx under Privacy, Accessibility.')
    expect((await use({ op: 'list' })).output).toContain('Allow Nyx under Privacy, Accessibility.')
    driver.lacks = ''
    await expect.poll(async () => (await rows())[0]?.missing).toBe('')
    expect((await begin()).ok).toBe(true)
  })
})

describe.skipIf(process.platform === 'win32')('the desktop on the server', () => {
  const token = 'app-token-0123456789'
  let folder: string
  let os: NyxOsInstance
  let driver: StandinDriver
  let did: { kind: string }[]
  let asked: string[]
  let door: Awaited<ReturnType<typeof openDoor>> | undefined
  const open = async (): Promise<void> => {
    door = await openDoor({ path: join(folder, 'desktop.sock'), driver, owner: {
      picture: async () => { const { width, height, pixels } = await driver.shoot(); return { width, height, pixels } },
      // As on the real screen: the driver hears it like any hand that isn't hers.
      hand: (input: { kind: string }) => { did.push(input); driver.ears?.hand({ kind: 'press' }); return Promise.resolve() },
    } })
  }
  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-own-desk-'))
    ;[did, asked, door, driver] = [[], [], undefined, new StandinDriver()]
    os = await createNyxOs({ homeDir: join(folder, 'home'), workspaceRoot: folder, port: 0, authToken: token, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, env: { NYX_DESKTOP_DOOR: folder } })
    await os.listen()
    os.kernel.on<{ code: string, reason: string }>('sentinel:approval-requested', ({ code, reason }) => { asked.push(reason); setTimeout(() => os.sentinel.decidePending(code, 'approve'), 1) })
  })
  afterEach(async () => { await os.shutdown(); await door?.close(); rmSync(folder, { recursive: true, force: true }) })

  const ask = async (path: string, body?: object, bearer = token): Promise<Record<string, any>> => (await fetch(os.http.baseUrl + path, { headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) })).json() as Promise<Record<string, any>>
  const desktop = async (): Promise<any> => (await ask('/api/computers')).desktop
  const use = (args: object): Promise<{ ok: boolean, output: string }> => os.tools.invoke('computer', args as Record<string, unknown>, { sessionId: 'talk', actor: 'nyx' })

  it('shows up when the owner turned it on, and she uses it only after they let her', async () => {
    expect(await desktop()).toBeNull()
    expect((await ask('/api/computers/screen')).error).toContain('Turn it on at the server with: nyx desktop on')
    await open()
    await expect.poll(desktop, { timeout: 10_000 }).toMatchObject({ id: 'server-desktop', isAllowed: false, missing: '', use: null })
    // It is not one of the computers that the owner connected, so it can't be removed there.
    expect((await ask('/api/computers')).computers).toEqual([])
    expect((await use({ op: 'list' })).output).toContain('"Computer use" is switched off')
    await ask('/api/computers/allow', {})
    expect((await use({ op: 'open', computer: 'server-desktop', apps: ['Notes'], minutes: 5, reason: 'The list' })).output).toContain('[b1 button \\"Bold\\"]')
    expect(asked).toEqual(['Nyx wants to use Notes on the server desktop.'])
    expect(await desktop()).toMatchObject({ isAllowed: true, use: { sessionId: 'talk', apps: ['Notes'], isWithOwner: false } })

    // The owner sees all of it, and only what is new.
    const shot = await ask('/api/computers/screen')
    expect([shot.width, shot.height, Buffer.from(shot.dataBase64, 'base64').toString('latin1', 1, 4)]).toEqual([800, 600, 'PNG'])
    expect(await ask(`/api/computers/screen?mark=${shot.mark}`)).toEqual({ ok: true, mark: shot.mark })

    // Their hand in the app is a hand at the computer.
    expect(await ask('/api/computers/hand', { kind: 'click', x: 5, y: 6 })).toEqual({ ok: true })
    expect(did).toEqual([{ kind: 'click', x: 5, y: 6 }])
    await expect.poll(async () => (await desktop()).use?.isWithOwner).toBe(true)
    expect((await use({ op: 'press', target: 'b1', screen: 1 })).output).toContain('The owner has mouse and keyboard right now.')
    expect(await ask('/api/computers/hands', { id: 'server-desktop', to: 'her' })).toEqual({ ok: true })
    await ask('/api/computers/stop', { id: 'server-desktop' })
    await expect.poll(() => driver.listeners).toBe(0)
  }, 20_000)

  it('shows its screen to nobody else, and comes back after a new start', async () => {
    await open()
    await expect.poll(async () => await desktop() !== null, { timeout: 10_000 }).toBe(true)
    for (const [path, body] of [['/api/computers/screen', undefined], ['/api/computers/hand', { kind: 'click', x: 1, y: 1 }], ['/api/computers/allow', {}]] as const) expect((await ask(path, body, 'somebody')).error).toBe('unauthorized')
    expect(did).toEqual([])
    await door?.close()
    await expect.poll(desktop).toBeNull()
    await open()
    await expect.poll(async () => await desktop() !== null, { timeout: 10_000 }).toBe(true)
  }, 30_000)
})
