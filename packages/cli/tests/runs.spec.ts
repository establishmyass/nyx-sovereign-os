import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentChatEvent } from '@nyx-os/agent'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

const until = async (what: string, check: () => boolean): Promise<void> => {
  const end = Date.now() + 5000
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('runs', () => {
  let folder: string
  let home: string
  let standin: DeepSeekStandin
  let open: NyxOsInstance[]

  async function boot(homeDir: string = home): Promise<NyxOsInstance> {
    const os = await createNyxOs({
      homeDir,
      workspaceRoot: folder,
      port: 0,
      authToken: 'runs-token-0123456789',
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl },
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
      dreamIntervalMs: 0,
    })
    open.push(os)
    await os.listen()
    return os
  }
  async function script(replies: StandinReply[]): Promise<void> {
    standin = await startDeepSeekStandin({ replies })
  }

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-runs-'))
    home = join(folder, 'home')
    open = []
  })
  afterEach(async () => {
    for (const os of open) await os.shutdown()
    await standin.close()
    rmSync(folder, { recursive: true, force: true })
  })

  const headers = { authorization: 'Bearer runs-token-0123456789' }
  const post = async (os: NyxOsInstance, path: string, body: object): Promise<Record<string, unknown>> =>
    (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json() as Promise<Record<string, unknown>>
  const read = async (os: NyxOsInstance, path: string): Promise<Record<string, unknown>> =>
    (await fetch(`${os.http.baseUrl}${path}`, { headers })).json() as Promise<Record<string, unknown>>
  const parse = (stream: string): { id: number, type: string, data: AgentChatEvent & { delta?: string } }[] => stream.split('\n\n').flatMap((block) => {
    const type = /^event: (.*)$/m.exec(block)?.[1]
    if (type === undefined) return []
    return [{ id: Number(/^id: (.*)$/m.exec(block)?.[1] ?? 0), type, data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? '{}') as AgentChatEvent }]
  })
  const command = (text: string): StandinReply => ({ reasoning: 'Run it.', toolCalls: [{ name: 'bash_exec', arguments: { command: text } }] })
  const lines = (name: string): number => existsSync(join(folder, name)) ? readFileSync(join(folder, name), 'utf8').trim().split('\n').length : 0

  it('goes on when the page closes, and any device can join from the start or from where it stopped', async () => {
    await script([{ content: 'One two three four five six seven eight nine ten.', chunkSize: 4, chunkDelayMs: 15 }])
    const os = await boot()
    const sent = await post(os, '/api/messages', { text: 'Count', sessionId: 's', clientKey: 'k1' })
    const phone = new AbortController()
    const first = await fetch(`${os.http.baseUrl}/api/runs/stream?id=${String(sent.runId)}`, { headers, signal: phone.signal })
    let seen = ''
    const reader = first.body!.getReader()
    while (!seen.includes('text-delta')) seen += new TextDecoder().decode((await reader.read()).value)
    phone.abort()

    // The same message again, as a phone sends it after a lost connection.
    expect(await post(os, '/api/messages', { text: 'Count', sessionId: 's', clientKey: 'k1' })).toEqual(sent)

    const lastSeen = parse(seen).at(-1)?.id ?? 0
    const [whole, rest] = await Promise.all([
      fetch(`${os.http.baseUrl}/api/runs/stream?id=${String(sent.runId)}`, { headers }).then(res => res.text()).then(parse),
      fetch(`${os.http.baseUrl}/api/runs/stream?id=${String(sent.runId)}`, { headers: { ...headers, 'last-event-id': String(lastSeen) } }).then(res => res.text()).then(parse),
    ])
    const textOf = (events: ReturnType<typeof parse>): string => events.filter(event => event.type === 'text-delta').map(event => event.data.delta).join('')
    expect(textOf(whole)).toBe('One two three four five six seven eight nine ten.')
    expect(textOf(parse(seen).filter(event => event.id <= lastSeen)) + textOf(rest)).toBe(textOf(whole))
    expect(whole.at(-1)).toMatchObject({ type: 'end', data: { status: 'done' } })
    expect(standin.requests).toHaveLength(1)
    expect(os.agent.listMessages('s').map(message => message.role)).toEqual(['user', 'assistant'])
  })

  it('answers two messages one after the other', async () => {
    await script([{ content: 'First answer.', chunkSize: 2, chunkDelayMs: 10 }, { content: 'Second answer.' }])
    const os = await boot()
    await post(os, '/api/messages', { text: 'First', sessionId: 's' })
    await post(os, '/api/messages', { text: 'Second', sessionId: 's' })
    await until('the first run is under way', () => os.agent.openRuns('s')[0]?.status === 'running')
    const now = await read(os, '/api/conversation?sessionId=s') as { messages: { content: string }[], openRuns: { status: string, message: string }[] }
    expect(now.openRuns.map(run => `${run.status}: ${run.message}`)).toEqual(['running: First', 'queued: Second'])
    expect(now.messages.map(message => message.content)).toEqual(['First'])
    await until('both are answered', () => os.agent.openRuns('s').length === 0)
    expect(os.agent.listMessages('s').map(message => message.content)).toEqual(['First', 'First answer.', 'Second', 'Second answer.'])
  })

  it('still says why an answer failed when the owner comes later', async () => {
    // She tries her second model too.
    await script([{ status: 402, errorMessage: 'Insufficient Balance' }, { status: 402, errorMessage: 'Insufficient Balance' }, { content: 'Now it works.' }])
    const os = await boot()
    await post(os, '/api/messages', { text: 'Hello', sessionId: 's' })
    await until('it failed', () => os.agent.openRuns('s').length === 0)
    expect(await read(os, '/api/conversation?sessionId=s')).toMatchObject({ openRuns: [], problem: expect.stringContaining('Insufficient Balance') })
    await post(os, '/api/messages', { text: 'Again', sessionId: 's' })
    await until('it is answered', () => os.agent.openRuns('s').length === 0 && os.agent.listMessages('s').length === 3)
    expect(await read(os, '/api/conversation?sessionId=s')).toMatchObject({ problem: '' })
  })

  it('sees the newest messages of a long conversation', async () => {
    await script([])
    const os = await boot()
    const store = (os.agent as unknown as { store: { ensureSession(input: object): void, appendMessage(id: string, message: object): void } }).store
    store.ensureSession({ id: 'long' })
    for (let i = 1; i <= 350; i += 1) store.appendMessage('long', { role: 'user', content: `m${i}` })
    const newest = os.agent.listMessages('long', 300)
    expect([newest[0]?.content, newest.at(-1)?.content]).toEqual(['m51', 'm350'])
    expect(os.agent.listMessages('long', 10, newest[0]?.id).at(-1)?.content).toBe('m50')
  })

  it('lets a new message take the place of a question that waits', async () => {
    await script([command('echo a >> ran.txt'), { content: 'All right, I left it.' }])
    const os = await boot()
    await post(os, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    const second = os.agent.startRun({ sessionId: 's', message: 'Wait, don\'t' })
    expect((await second.result)?.text).toBe('All right, I left it.')
    expect(os.sentinel.pendingApprovals()).toEqual([])
    expect(os.agent.listRuns({ sessionId: 's' }).map(run => run.status)).toEqual(['done', 'stopped'])
    expect(lines('ran.txt')).toBe(0)
  })

  it('runs an approved step once when two devices answer at the same time', async () => {
    await script([command('echo a >> ran.txt'), { content: 'Done.' }])
    const os = await boot()
    const sent = await post(os, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    const code = os.sentinel.pendingApprovals()[0]?.code
    const answers = await Promise.all([
      post(os, '/api/approvals/decide', { code, decision: 'approve' }),
      post(os, '/api/approvals/decide', { code, decision: 'approve' }),
      post(os, '/api/approvals/decide', { code, decision: 'deny' }),
    ])
    expect(answers.filter(answer => answer.decided === true)).toHaveLength(1)
    await until('the run ends', () => os.agent.getRun(String(sent.runId))?.status === 'done')
    expect(lines('ran.txt')).toBe(1)
    expect(os.sentinel.recentApprovals()[0]?.status).toBe('finished')
  })

  it.each(['a normal restart', 'a crash'])('keeps a question through %s, and runs the step once after the yes', async (kind) => {
    await script([command('echo a >> ran.txt'), { content: 'It is done.' }])
    const before = await boot()
    const sent = await post(before, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => before.sentinel.pendingApprovals().length === 1)
    const asked = before.sentinel.pendingApprovals()[0]

    let next = home
    if (kind === 'a crash') {
      // The files as a power cut would leave them, with nothing written on the way out.
      next = join(folder, 'after')
      cpSync(home, next, { recursive: true })
    } else {
      await before.shutdown()
    }
    const after = await boot(next)
    expect(after.sentinel.pendingApprovals()).toEqual([asked])
    await until('she waits again', () => after.agent.getRun(String(sent.runId))?.status === 'waiting')
    // A device that joins now sees the question in the conversation.
    const shown: string[] = []
    after.agent.followRun(String(sent.runId), 0, ({ event }) => { if (event.type === 'approval') shown.push(event.approval.code) }, () => undefined)?.()
    expect(shown).toEqual([asked?.code])
    expect(standin.requests).toHaveLength(1)
    expect(lines('ran.txt')).toBe(0)

    expect((await post(after, '/api/approvals/decide', { code: asked?.code, decision: 'approve' })).decided).toBe(true)
    await until('the run ends', () => after.agent.getRun(String(sent.runId))?.status === 'done')
    expect(lines('ran.txt')).toBe(1)
    expect(after.agent.listMessages('s').map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(after.agent.listMessages('s').at(-1)?.content).toBe('It is done.')
  })

  it('lets a new message take the place of a question from before a restart', async () => {
    await script([command('echo a >> ran.txt'), { content: 'Something else, then.' }])
    const before = await boot()
    const { runId } = await post(before, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => before.sentinel.pendingApprovals().length === 1)
    await before.shutdown()
    const after = await boot()
    await until('she waits again', () => after.agent.getRun(String(runId))?.status === 'waiting')
    const next = await post(after, '/api/messages', { text: 'Leave it', sessionId: 's' })
    await until('she answers', () => after.agent.getRun(String(next.runId))?.status === 'done')
    expect(after.agent.getRun(String(runId))?.status).toBe('stopped')
    expect(after.sentinel.pendingApprovals()).toEqual([])
    expect(lines('ran.txt')).toBe(0)
  })

  it('never starts a step again that a crash cut off', async () => {
    await script([command('echo a >> ran.txt; sleep 1'), { content: 'I will check first.' }])
    const before = await boot()
    await post(before, '/api/messages', { text: 'Do it', sessionId: 's' })
    await until('she asks', () => before.sentinel.pendingApprovals().length === 1)
    before.sentinel.decidePending(before.sentinel.pendingApprovals()[0]?.code ?? '', 'approve')
    await until('the command has started', () => lines('ran.txt') === 1)
    cpSync(home, join(folder, 'after'), { recursive: true })
    const after = await boot(join(folder, 'after'))
    await until('the run ends', () => after.agent.listRuns({ sessionId: 's' })[0]?.status === 'done')
    expect(lines('ran.txt')).toBe(1)
    const result = after.agent.listMessages('s').find(message => message.role === 'tool')
    expect(result?.content).toContain('It may or may not have finished')
  })

  it('writes an answer again that a restart cut off, and keeps the message only once', async () => {
    await script([{ content: 'A long answer that takes a while.', chunkSize: 2, chunkDelayMs: 40 }, { content: 'The whole answer.' }])
    const before = await boot()
    await post(before, '/api/messages', { text: 'Tell me', sessionId: 's' })
    await until('she writes', () => standin.requests.length === 1)
    await before.shutdown()
    const answers: { text: string }[] = []
    const after = await createNyxOs({
      homeDir: home, workspaceRoot: folder, port: 0,
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl },
      enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, dreamIntervalMs: 0,
    })
    open.push(after)
    after.kernel.on<{ text: string }>('agent:resumed-answer', (answer) => { answers.push(answer) })
    // A second program on the same files, such as `nyx doctor`, leaves the owner's turns alone.
    expect(after.agent.listRuns({ open: true })).toHaveLength(1)
    expect(standin.requests).toHaveLength(1)
    await after.listen()
    await until('the answer comes', () => answers.length === 1)
    expect(answers[0]?.text).toBe('The whole answer.')
    expect(after.agent.listMessages('s').map(message => message.content)).toEqual(['Tell me', 'The whole answer.'])
    // A phone that saw the start of the first try learns that it was cut off, instead of missing the new one.
    const seen: string[] = []
    after.agent.followRun(after.agent.listRuns({ sessionId: 's' })[0]?.id ?? '', 7, ({ event }) => { seen.push(event.type) }, () => { seen.push('end') })
    expect(seen[0]).toBe('resumed')
    expect(seen).toContain('text-delta')
    expect(seen.at(-1)).toBe('end')
  })

  it('doesn\'t go on with jobs that start again by themselves', async () => {
    await script([command('echo a >> ran.txt')])
    const before = await boot()
    const job = before.agent.startRun({ sessionId: 'job', message: 'Scheduled', actor: 'scheduler' })
    job.result?.catch(() => undefined)
    await until('she asks', () => before.sentinel.pendingApprovals().length === 1)
    await before.shutdown()
    const after = await boot()
    expect(after.sentinel.pendingApprovals()).toEqual([])
    expect(after.agent.getRun(job.runId)?.status).toBe('interrupted')
  })

  it('keeps what was written when the model breaks off or the owner stops her', async () => {
    await script([
      { content: 'Half an answer that breaks', chunkSize: 5, chunkDelayMs: 10, dropAfterChunks: 4 },
      { content: 'A slow answer that the owner stops.', chunkSize: 4, chunkDelayMs: 30 },
    ])
    const os = await boot()
    const broken = os.agent.startRun({ sessionId: 's', message: 'One', durable: true })
    await expect(broken.result).rejects.toThrow()
    expect(os.agent.getRun(broken.runId)).toMatchObject({ status: 'failed' })
    expect(os.agent.listMessages('s').at(-1)).toMatchObject({ role: 'assistant', content: expect.stringMatching(/^Half/) as string })

    const slow = os.agent.startRun({ sessionId: 's', message: 'Two', onEvent: (event) => { if (event.type === 'text-delta') os.agent.stopRun(slow.runId) } })
    await expect(slow.result).rejects.toThrow()
    expect(os.agent.getRun(slow.runId)?.status).toBe('stopped')
    expect(os.agent.listMessages('s').at(-1)?.content).toMatch(/^A sl/)
  })
})
