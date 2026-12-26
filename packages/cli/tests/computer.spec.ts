import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// The owner's side, as it runs in the desktop app. Only the system below it is a stand-in.
import { connectComputer, pair } from '../../../apps/desktop/src/computer/computer.js'
import { StandinDriver } from '../../../apps/desktop/tests/support/standin-driver.js'
import { startDeepSeekStandin, type DeepSeekStandin } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

type Computer = ReturnType<typeof connectComputer>
interface Row { id: string, name: string, isOnline: boolean, missing: string, use: { sessionId: string, apps: string[], until: number, isWithOwner: boolean } | null }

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

  it('goes from six digits to a press on the owner\'s screen', async () => {
    expect((await use({ op: 'list' })).output).toContain('"Computer use" is switched off')
    await expect(pair(os.http.baseUrl, '000000', 'computer-1')).rejects.toThrow('These digits are wrong or too old.')
    const { code } = await post('/api/computers/pair')
    // She may use one now, but there is none yet.
    expect((await use({ op: 'list' })).output).toContain('The owner connects one in the app under Connections, Connect a computer.')
    const pairing = await pair(os.http.baseUrl, ` ${String(code).slice(0, 3)} ${String(code).slice(3)}`, 'computer-1')
    computer = dial(pairing)
    await expect.poll(async () => (await rows())[0]?.isOnline).toBe(true)
    expect(states).toEqual(['connected'])

    expect((await use({ op: 'list' })).output).toContain('"apps":["Notes","Mail","Bank"]')
    expect((await begin()).output).toContain('[b1 button \\"Bold\\"]')
    expect(asked).toEqual([expect.stringMatching(/^She wants to use Notes on /)])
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
