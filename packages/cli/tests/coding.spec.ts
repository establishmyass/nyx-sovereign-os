import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CodingAgent } from '@nyx-os/slots'
import { DoorWorkspace } from '@nyx-os/workspace'
import { openAcp } from '../../adapters/src/index.ts'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply, type StandinRequest } from '../../llm/tests/support/deepseek-standin.ts'
import { startDoorStandin, type DoorStandin } from '../../workspace/tests/support/door-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

const PROGRAM = fileURLToPath(new URL('../../coding/tests/support/agent.mjs', import.meta.url))
const DO = (...acts: object[]): string => `Do this. DO:${JSON.stringify(acts)}`
const use = (name: string, args: object): StandinReply => ({ toolCalls: [{ name, arguments: args as Record<string, unknown> }] })
const answersIn = (request: StandinRequest): string[] => request.messages.filter(message => message.role === 'tool').map(message => JSON.stringify(message.content))

const standinAgent: CodingAgent = {
  id: 'standin', name: 'Standin', company: 'Standin Inc', key: { name: 'CODING_STANDIN_KEY', label: 'Standin', page: 'https://keys.example.com' },
  provider: { origin: 'https://api.anthropic.com', header: 'x-api-key', allows: () => false },
  signIn: { plan: 'Standin plan', sites: ['example.com'], command: process.execPath, args: ['-e', 'console.log("https://login.example.com/device"); process.stdin.once("data", () => process.exit(0))'], env: {} },
  open: place => openAcp({ command: process.execPath, args: [PROGRAM], env: place.key === '' ? {} : { KEY: place.key } }, place),
}

/** A program starts before she asks, and that takes a while on a busy machine. */
const PATIENT = { timeout: 15_000 }

describe('a coding agent among everything else that she does', { timeout: 20_000 }, () => {
  let folder: string
  let door: DoorStandin
  let model: DeepSeekStandin
  let os: NyxOsInstance
  let answer: (request: StandinRequest) => StandinReply
  let asked: { sessionId: string, toolName: string, code: string, reason: string }[]
  const headers = { authorization: 'Bearer app-token-0123456789' }
  const api = async (path: string, body?: object): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, body === undefined ? { headers } : { method: 'POST', headers: { ...headers, origin: os.http.baseUrl }, body: JSON.stringify(body) })).json()
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: join(folder, 'work', 'site'), encoding: 'utf8' }).trim()

  const yes = (): void => { os.kernel.on<{ code: string }>('sentinel:approval-requested', ({ code }) => { setTimeout(() => os.sentinel.decidePending(code, 'approve'), 1) }) }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-coding-'))
    mkdirSync(join(folder, 'work', 'site'), { recursive: true })
    writeFileSync(join(folder, 'work', 'site', 'index.js'), 'one\n')
    git('init', '-q', '-b', 'main')
    door = await startDoorStandin(folder, join(folder, 'work'))
    model = await startDeepSeekStandin({ replies: request => answer(request) })
    os = await createNyxOs({
      homeDir: join(folder, 'home'), workspace: new DoorWorkspace({ root: join(folder, 'work'), door: door.door }), port: 0, authToken: 'app-token-0123456789',
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl }, enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0,
    })
    await os.listen()
    await (os.workspace as DoorWorkspace).look()
    os.abilities.slot('coding-agents')?.fill(standinAgent)
    asked = []
    os.kernel.on<(typeof asked)[number]>('sentinel:approval-requested', (question) => { asked.push(question) })
  })
  afterEach(async () => {
    await os.shutdown()
    await model.close()
    door.close()
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  it('works for her after the owner\'s yes, reports unapproved publishing to Nyx, and brings a branch back', async () => {
    expect(os.tools.list().some(({ name }) => name === 'coding_agent')).toBe(false)
    await api('/api/keys/save', { name: 'CODING_STANDIN_KEY', value: 'key-for-the-agent' })
    expect(os.tools.list().some(({ name }) => name === 'coding_agent')).toBe(true)

    const task = DO({ ask: { kind: 'execute', title: 'Run the tests', rawInput: { command: 'npm test' } } }, { ask: { kind: 'execute', title: 'Publish it', rawInput: { command: 'npm publish' } } }, { env: 1 }, { write: ['index.js', 'two\n'] })
    answer = request => answersIn(request).length === 0 ? use('coding_agent', { op: 'start', project: 'site', task }) : { content: 'It is on a branch.' }
    const chat = os.agent.chat({ sessionId: 'talk', message: 'Let the agent change index.js' })
    await expect.poll(() => asked.length, PATIENT).toBe(1)
    expect(asked[0]).toMatchObject({ sessionId: 'talk', toolName: 'coding_agent', reason: expect.stringContaining('Nyx wants to give Standin a copy of the project "site", so Standin Inc gets to see it.') as string })
    expect(existsSync(door.plugins)).toBe(false)
    os.sentinel.decidePending(asked[0]?.code ?? '', 'approve')
    expect((await chat).text).toBe('It is on a branch.')
    expect(asked).toHaveLength(1)
    expect(os.sentinel.pendingApprovals()).toEqual([])
    expect(os.sentinel.recentAudit()).toContainEqual(expect.objectContaining({toolName:'coding_agent_step',decision:'refer-to-nyx'}))

    const [job] = os.coding.list()
    expect(job).toMatchObject({ state: 'done', branch: `agent/${job?.id}` })
    expect(git('show', `${job?.branch}:index.js`)).toBe('two')
    // Even the temporary job token is absent from the saved report and model inputs.
    expect(job?.report).toContain('"KEY":"[REDACTED]"')
    expect(job?.report).not.toContain('key-for-the-agent')
    expect(job?.report).not.toContain('standin-key')
    const heard = answersIn(model.requests.at(-1) as StandinRequest).join()
    expect(heard).toContain('Run the tests')
    expect(heard).toContain('Not allowed: Publish it')
    expect(heard).toContain('No action taken')
    expect(heard).not.toMatch(/nyx_[\w-]{40}/)
    expect(heard).not.toContain('key-for-the-agent')
    expect(os.sentinel.hasOutsideText('talk')).toBe(true)
    expect(JSON.stringify(await api('/api/coding'))).not.toContain('key-for-the-agent')
    const receipt = await api(`/api/coding/receipt?id=${job?.id}`)
    expect(receipt.job).toMatchObject({ branch: job?.branch, commit: git('rev-parse', job!.branch), changed: expect.stringContaining('index.js'), tests: 'unverified', origin: 'talk', preview: true })
    expect(JSON.stringify(receipt)).not.toContain('key-for-the-agent')
    expect((await api('/api/coding/changes', { id: job?.id, commit: 'HEAD' })).ok).toBe(false)
    expect((await api('/api/coding/changes', { id: job?.id, commit: receipt.job.commit })).text).toContain('+two')
    expect((await fetch(`${os.http.baseUrl}/api/coding/receipt?id=${job?.id}`)).status).toBe(401)
    expect((await fetch(`${os.http.baseUrl}/api/coding/changes`, { method: 'POST' })).status).toBe(401)
  })

  it('says in the chat where she started it that it is done, when nobody waited for it', async () => {
    await api('/api/keys/save', { name: 'CODING_STANDIN_KEY', value: 'key-for-the-agent' })
    yes()
    const task = DO({ wait: 300 }, { write: ['index.js', 'two\n'] })
    answer = request => answersIn(request).length === 0 ? use('coding_agent', { op: 'start', project: 'site', task, waitMinutes: 0 }) : { content: 'It works on it.' }
    expect((await os.agent.chat({ sessionId: 'talk', message: 'Let the agent change index.js' })).text).toBe('It works on it.')
    await expect.poll(() => os.agent.listMessages('talk').at(-1)?.content, { timeout: 5000 }).toContain('**Standin is done**')
    expect(os.agent.listMessages('talk').at(-1)).toMatchObject({ role: 'assistant', fromWork: os.coding.list()[0]?.id })
  })

  it('works with its key and never sees it, where it takes another address for its AI', async () => {
    let heard = ''
    let complete = true
    const provider = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (body.model !== 'claude-sonnet-5-6' || body.service_tier !== 'standard_only' || body.max_tokens !== 64) { res.writeHead(400).end(); return }
      heard += String(req.headers['x-api-key'])
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'message', model: body.model, content: [{ type: 'text', text: 'It is fine' }],
        usage: complete ? { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } : undefined }))
    })
    await new Promise<void>((done) => { provider.listen(0, '127.0.0.1', done) })
    try {
      os.abilities.slot('coding-agents')?.fill({
        id: 'keyless', name: 'Keyless', company: 'Keyless Inc', key: { name: 'CODING_KEYLESS_KEY', label: 'Keyless' }, provider: { origin: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`, allows: (method, path) => (method === 'POST' && path === '/v1/messages') || (method === 'GET' && path === '/v1/models'), header: 'x-api-key' },
        open: place => openAcp({ command: process.execPath, args: [PROGRAM], env: { KEY: place.key, BASE: place.keyAddress } }, place),
      } as CodingAgent)
      await api('/api/keys/save', { name: 'CODING_KEYLESS_KEY', value: 'key-that-costs-money' })
      yes()
      const run = (args: object): Promise<{ output: string }> => os.tools.invoke('coding_agent', args as Record<string, unknown>, { sessionId: 'talk', actor: 'nyx' })
      await run({ op: 'start', project: 'site', task: DO({ think: '/v1/messages' }, { env: 1 }, { write: ['index.js', 'two\n'] }) })
      const [job] = os.coding.list()
      expect(job).toMatchObject({ state: 'done' })
      expect(job?.report).toContain('200: {')
      expect(job?.report).toContain('It is fine')
      expect(job?.usd).toBe(0.0002)
      expect(os.router.dailySummary().totalCostUsd).toBeCloseTo(0.0002, 8)
      expect(heard).toBe('key-that-costs-money')
      expect(job?.report).not.toContain('key-that-costs-money')
      expect(job?.report).toContain('"KEY":"[REDACTED]"')
      await run({ op: 'go_on', id: job!.id, task: DO({ read: 'index.js' }, { cost: 4 }) })
      expect(os.coding.need(job!.id)).toMatchObject({ state: 'done', usd: 0.0002, report: 'two' })
      expect(os.router.dailySummary().totalCostUsd).toBeCloseTo(0.0002, 8)
      complete = false
      await run({ op: 'go_on', id: job!.id, task: DO({ think: '/v1/messages' }) })
      expect(os.coding.need(job!.id)).toMatchObject({ state: 'failed', usd: 0.0002, note: expect.stringContaining('remains reserved') })
      expect((await run({ op: 'go_on', id: job!.id, task: DO() })).output).toContain('no verified receipt')
      await os.coding.signOut('keyless')
      expect(os.coding.need(job!.id).given).toBe('')
    } finally {
      provider.closeAllConnections()
      provider.close()
    }
  })

  it('never gets a key that was hidden from her', async () => {
    await api('/api/keys/save', { name: 'CODING_STANDIN_KEY', value: 'key-for-the-agent' })
    writeFileSync(join(folder, 'work', 'notes.txt'), 'token: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n')
    yes()
    const run = (tool: string, args: Record<string, unknown>): Promise<{ output: string }> => os.tools.invoke(tool, args, { sessionId: 'talk', actor: 'nyx' })
    const { output } = await run('fs_read', { path: 'notes.txt' })
    expect(output).not.toContain('ghp_abc')
    const sign = /token: ([^\\"]+)/.exec(output)?.[1] ?? ''
    expect(sign.length).toBeGreaterThan(3)
    await run('coding_agent', { op: 'start', project: 'site', task: DO({ say: `The token is ${sign}` }) })
    expect(os.coding.list()[0]).toMatchObject({ state: 'done', report: `The token is ${sign}` })
    expect(os.coding.list()[0]?.task).not.toContain('ghp_abc')
  })

  it('keeps project access separate from publishing and reports each refusal to Nyx', async () => {
    await api('/api/keys/save', { name: 'CODING_STANDIN_KEY', value: 'key-for-the-agent' })
    yes()
    const run = async (args: object): Promise<any> => JSON.parse((await os.tools.invoke('coding_agent', args as Record<string, unknown>, { sessionId: 'talk', actor: 'nyx' })).output.replace(/^<<<.*>>>$/gm, ''))
    const { id } = await run({ op: 'start', project: 'site', task: DO() })
    expect(asked).toHaveLength(1)
    // This chat has words from outside in it now, and that changes nothing for a step inside of the copy.
    expect(os.sentinel.hasOutsideText('talk')).toBe(true)
    await run({ op: 'start', project: 'site', task: DO({ ask: { kind: 'execute', title: 'Test', rawInput: { command: 'npm test' } } }) })
    for (const args of [{ op: 'list' }, { op: 'wait', id }, { op: 'stop', id }, { op: 'go_on', id, task: DO({ ask: { kind: 'execute', title: 'Test', rawInput: { command: 'npm test' } } }) }]) await run(args)
    expect(asked).toHaveLength(1)
    const push = DO({ ask: { kind: 'execute', title: 'Push', rawInput: { command: 'git push' } } })
    for (let i=0;i<2;i++) {
      const job = await run({op:'go_on',id,task:push})
      expect(job.note).toContain('Not allowed: Push')
    }
    expect(os.sentinel.recentAudit().filter(row=>row.toolName==='coding_agent_step' && row.decision==='refer-to-nyx')).toHaveLength(2)
    expect(asked).toHaveLength(1)
    // A command that nobody could judge in time.
    const before = Date.now()
    await run({ op: 'go_on', id, task: DO({ ask: { kind: 'execute', title: 'x', rawInput: { command: `rm -${'rf'.repeat(3900)}!` } } }) })
    expect(Date.now() - before).toBeLessThan(4000)
  })

  it('declines paid external work before a job can overrun a goal or daily limit', async () => {
    await api('/api/keys/save', { name: 'CODING_STANDIN_KEY', value: 'key-for-the-agent' })
    yes()
    const run = (sessionId: string) => os.tools.invoke('coding_agent', { op: 'start', project: 'site', waitMinutes: 0, task: DO({ cost: 2.5 }) }, { sessionId, actor: 'nyx' })
    expect(await run('goal:one:turn:1')).toMatchObject({ ok: false, output: expect.stringContaining('cannot guarantee') })
    os.router.setDailyBudget(2)
    expect(await run('talk')).toMatchObject({ ok: false, output: expect.stringContaining('cannot guarantee') })
    expect(os.coding.list()).toHaveLength(0)
    expect(os.router.dailySummary().totalCostUsd).toBe(0)
  })

  it('stops an external job using a key when the owner adds a hard limit', async () => {
    await api('/api/keys/save', { name: 'CODING_STANDIN_KEY', value: 'key-for-the-agent' })
    yes()
    await os.tools.invoke('coding_agent', { op: 'start', project: 'site', waitMinutes: 0, task: DO({ say: 'Started.' }, { wait: 60_000 }) }, { sessionId: 'talk', actor: 'nyx' })
    const id = os.coding.list()[0]?.id ?? ''
    // Allow the isolated process to boot on a busy runner. The stop deadline below is unchanged.
    await expect.poll(() => os.coding.nowOf(id), PATIENT).toContain('Started.')
    os.router.setDailyBudget(2)
    expect(await os.coding.wait(id, 8000, 'talk')).toMatchObject({ state: 'stopped', note: expect.stringContaining('daily spending limit') })
  })

  it('keeps an existing Gemini CLI key on its own adapter without transferring it to Antigravity', async () => {
    const legacy = await createNyxOs({
      homeDir: join(folder, 'legacy'), port: 0, env: { CODING_GEMINI_KEY: 'legacy-gemini-key' },
      enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0,
    })
    try {
      const agents = legacy.coding.agents()
      expect(agents.find(agent => agent.id === 'gemini')).toMatchObject({ name: 'Gemini CLI', hasKey: true, isReady: true })
      expect(agents.find(agent => agent.id === 'antigravity')).toMatchObject({ hasKey: false, isReady: false })
      expect(JSON.stringify(agents)).not.toContain('legacy-gemini-key')
    } finally { await legacy.shutdown() }
  })

  it('is connected, shown and stopped in the app', async () => {
    const find = (state: any): any => state.agents.find(({ id }: { id: string }) => id === 'standin')
    const first = await api('/api/coding')
    expect(first).toMatchObject({ ok: true, isPossible: true, isOn: false, signIn: null, jobs: [] })
    expect(first.agents.map(({ name }: { name: string }) => name)).toEqual(['Claude Code', 'Codex', 'Antigravity', 'FreeHand', 'Standin'])
    expect(first.agents[2]).toMatchObject({ id: 'antigravity', plan: 'Google account', key: { name: 'CODING_ANTIGRAVITY_KEY' } })
    expect(first.agents[3]).toMatchObject({ id: 'freehand', key: { name: 'CODING_FREEHAND_KEY' } })
    expect(find(first)).toMatchObject({ plan: 'Standin plan', isReady: false })
    expect(await api('/api/coding/sign-in', { agent: 'gemini' })).toEqual({ ok: false, error: 'There is no such agent.' })
    expect(await api('/api/coding/sign-in', { agent: 'nobody' })).toEqual({ ok: false, error: 'There is no such agent.' })

    await api('/api/coding/sign-in', { agent: 'standin' })
    await expect.poll(async () => (await api('/api/coding')).signIn?.links).toEqual(['https://login.example.com/device'])
    await api('/api/coding/sign-in/say', { words: 'ABCD-1234' })
    await expect.poll(async () => (await api('/api/coding')).signIn?.state).toBe('done')
    expect(find(await api('/api/coding/sign-in/stop', {}))).toMatchObject({ isSignedIn: true, isReady: true })
    // The code stands nowhere.
    for (const file of ['settings.json', 'state/coding.sqlite', 'state/coding.sqlite-wal']) expect(readFileSync(join(folder, 'home', file), 'latin1')).not.toContain('ABCD-1234')

    yes()
    await os.tools.invoke('coding_agent', { op: 'start', project: 'site', waitMinutes: 0, task: DO({ wait: 60_000 }) }, { sessionId: 'talk', actor: 'nyx' })
    const [{ id } = { id: '' }] = os.coding.list()
    os.router.setDailyBudget(2)
    expect((await api('/api/coding')).jobs[0]).toMatchObject({ id, agent: 'Standin', project: 'site', state: 'working' })
    expect((await api('/api/coding/stop', { id })).jobs[0]).toMatchObject({ id, state: 'stopped' })
    expect(find(await api('/api/coding/sign-out', { agent: 'standin' }))).toMatchObject({ isReady: false })
    for (const path of ['/api/coding', '/api/coding/sign-in']) expect((await fetch(`${os.http.baseUrl}${path}`, { method: path.endsWith('in') ? 'POST' : 'GET' })).status).toBe(401)
  })

  it('is gone for her while the owner has it switched off', async () => {
    await api('/api/keys/save', { name: 'CODING_STANDIN_KEY', value: 'key-for-the-agent' })
    os.abilities.turn('coding-agents', false)
    expect(await os.tools.invoke('coding_agent', { op: 'start', project: 'site', task: DO() }, { sessionId: 'talk', actor: 'nyx' })).toMatchObject({ ok: false, output: expect.stringContaining('"Coding agents" is switched off') as string })
    expect(os.coding.list()).toEqual([])
  })
})
