import { createECDH, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SettingsStore } from '@nyx-os/kernel'
import * as network from '../../kernel/src/guarded-fetch.ts'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from '../../llm/tests/support/deepseek-standin.ts'
import { createNyxOs, type NyxOsInstance } from '../src/index.ts'

const until = async (what: string, check: () => boolean): Promise<void> => {
  const end = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('the app', { timeout: 15_000 }, () => {
  let folder: string
  let standin: DeepSeekStandin | undefined
  let os: NyxOsInstance

  const headers = { authorization: 'Bearer app-token-0123456789' }
  async function boot(replies: StandinReply[] = [], env: NodeJS.ProcessEnv = {}): Promise<void> {
    standin ??= await startDeepSeekStandin({ replies })
    os = await createNyxOs({
      homeDir: join(folder, 'home'),
      workspaceRoot: folder,
      port: 0,
      authToken: 'app-token-0123456789',
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl, ...env },
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
    })
    await os.listen()
  }
  const get = async (path: string): Promise<any> => (await fetch(`${os.http.baseUrl}${path}`, { headers })).json()
  const post = async (path: string, body: object = {}): Promise<any> =>
    (await fetch(`${os.http.baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()

  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-app-')) })
  afterEach(async () => {
    vi.restoreAllMocks()
    await os.shutdown()
    await standin?.close()
    standin = undefined
    rmSync(folder, { recursive: true, force: true })
  })

  it('serves every file it names, and allows no code from anywhere else', async () => {
    await boot()
    const { baseUrl } = os.http
    expect((await fetch(`${baseUrl}/`)).status).toBe(401)
    const page = await fetch(`${baseUrl}/`, { headers })
    const csp = page.headers.get('content-security-policy') ?? ''
    expect(csp).toContain('script-src \'self\'')
    expect(csp).not.toContain('unsafe')
    expect(await page.text()).not.toMatch(/ style=| on\w+=|<script>/)
    for (const screen of ['/activity', '/nyx', '/library']) expect((await fetch(`${baseUrl}${screen}`, { headers })).status).toBe(200)

    // The files hold nothing private, so the service worker can fetch them before the sign-in.
    const worker = await (await fetch(`${baseUrl}/sw.js`)).text()
    expect(worker).toMatch(/^const VERSION = '[0-9a-f]{12}'/)
    const files = JSON.parse(/^const FILES = (.*)$/m.exec(worker)?.[1] ?? '[]') as string[]
    expect(files.length).toBeGreaterThan(15)
    const manifest = await (await fetch(`${baseUrl}/manifest.webmanifest`)).json() as { icons: { src: string }[] }
    for (const path of [...files, ...manifest.icons.map(item => item.src)]) {
      const file = await fetch(`${baseUrl}${path}`)
      expect(`${path} ${file.status}`).toBe(`${path} 200`)
      const body = await file.text()
      for (const [, target = ''] of path.endsWith('.js') ? body.matchAll(/from '\.\/([\w-]+\.js)'/g) : []) expect(files).toContain(`/app/js/${target}`)
    }
    for (const path of ['/app/../package.json', '/app/%2e%2e/package.json', '/app//etc/passwd', '/app/js']) {
      expect((await fetch(`${baseUrl}${path}`, { headers })).status).toBe(404)
    }
    const etag = (await fetch(`${baseUrl}/app/app.css`)).headers.get('etag') ?? ''
    expect((await fetch(`${baseUrl}/app/app.css`, { headers: { 'if-none-match': etag } })).status).toBe(304)
  })

  it('shows just this chat’s routes, charges and still-allowed sources, even after later work elsewhere', async () => {
    await boot([{ content: 'Use the saved address.' }])
    const path = '/api/conversation/details'
    const sessionId = 'app-1'
    expect((await fetch(os.http.baseUrl + path, { method: 'POST', body: JSON.stringify({ sessionId }) })).status).toBe(401)
    expect(await post(path)).toMatchObject({ ok: false })
    const address = 'Parcel address: 20 Alder Street'
    const { memory } = await post('/api/memories/save', { content: address })
    await os.agent.chat({ message: 'Where should my parcel go?', sessionId, actor: 'web-app:Phone' })
    const [actual] = os.router.recentRuns(10, sessionId)
    expect(actual?.route).toMatch(/^deepseek\//)
    expect(actual?.costUsd).toBeGreaterThan(0)
    expect(actual?.why).toBeTruthy()
    expect(actual?.effort).toBeTruthy()
    // A prefix match would leak these rows. Filtering after LIMIT would lose the original chat.
    const other = 'app-10'
    for (let i = 0; i < 12; i++) {
      os.router.chooseFor({ kind: 'chat', role: 'coordinator', sessionId: other, runId: `elsewhere-${i}`, route: 'google/gemini-4-neon', effort: 'high', words: 'private words' })
      os.router.noteCost({ provider: 'google', model: 'gemini-4-neon', sessionId: other, costUsd: 3 })
      os.router.noteEnd(other, { ended: 'stopped', steps: 1, ms: 3 })
    }
    const details = await post(path, { sessionId })
    expect(details.recent).toEqual([{ route: actual?.route, destinations: [new URL(standin!.baseUrl).origin], at: actual?.at, effort: actual?.effort, why: actual?.why, costUsd: actual?.costUsd, ended: 'done' }])
    expect(details.sources).toContainEqual(expect.objectContaining({ kind: 'memory', title: address }))
    const elsewhere = await post(path, { sessionId: other })
    expect(elsewhere.recent).toHaveLength(10)
    expect(elsewhere.recent[0]).toMatchObject({ route: 'google/gemini-4-neon', effort: 'high', costUsd: 3, ended: 'stopped' })
    expect(elsewhere.sources).toEqual([])
    expect(elsewhere.recent[0].destinations).toEqual([])
    expect(JSON.stringify(elsewhere)).not.toContain('private words')
    await post('/api/models/history',{previous:true,enabled:false})
    await post('/api/models/history',{clear:true})
    os.kernel.emit('llm:destination',{sessionId,origin:'https://example.org'})
    expect((await post(path,{sessionId})).recent[0]).toMatchObject({destinations:[],costUsd:actual?.costUsd})
    expect(await post(path, { sessionId: 'app-%' })).toMatchObject({ recent: [], sources: [] })
    await post('/api/memories/forget', { id: memory.id })
    expect((await post(path, { sessionId })).sources).toEqual([])
  })

  it('changes what she may do at once, and keeps the choice after a restart', async () => {
    await boot([{ toolCalls: [{ name: 'bash_exec', arguments: { command: 'echo hi' } }] }, { content: 'I may not do that.' }])
    expect((await get('/api/nyx')).policy.find((group: { id: string }) => group.id === 'commands').choice).toBe('ask')
    expect((await post('/api/nyx/policy', { id: 'commands', choice: 'maybe' })).ok).toBe(false)
    expect((await post('/api/nyx/policy', { id: 'nothing', choice: 'allow' })).ok).toBe(false)
    expect((await post('/api/nyx/policy', { id: 'own-requests', choice: 'allow' })).ok).toBe(false)
    expect((await post('/api/nyx/policy', { id: 'commands', choice: 'deny' })).ok).toBe(true)
    const { runId } = await post('/api/messages', { text: 'Say hi', sessionId: 's' })
    await until('the run ends', () => os.agent.getRun(runId)?.status === 'done')
    expect(os.sentinel.pendingApprovals()).toEqual([])
    expect(os.agent.listMessages('s').find(message => message.role === 'tool')?.content).not.toContain('hi\n')

    expect((await post('/api/nyx/quiet-hours', { startHour: 22, endHour: 7, timeZone: 'Nowhere/Land' })).ok).toBe(false)
    expect((await post('/api/nyx/quiet-hours', { startHour: 22, endHour: 7, timeZone: 'America/Chicago' })).ok).toBe(true)
    expect((await post('/api/nyx/model', { choice: 'best' })).ok).toBe(true)
    await os.shutdown()
    await boot()
    const after = await get('/api/nyx')
    expect(after.policy.find((group: { id: string }) => group.id === 'commands').choice).toBe('deny')
    expect(after.quietHours).toEqual({ startHour: 22, endHour: 7, timeZone: 'America/Chicago' })
    expect(after.models.choice).toBe('best')
  })

  it('stores a key without ever showing it, and says whether it works', async () => {
    await boot([{ content: 'I am ready.' }, { status: 401, errorMessage: 'Authentication Fails, Your api key is invalid' }])
    expect((await post('/api/nyx/key', { name: 'PATH', value: 'x' })).ok).toBe(false)
    expect(await post('/api/nyx/key', { name: 'OPENAI_API_KEY', value: 'fake-key-for-a-test' })).toMatchObject({ configured: true })
    const settings = await get('/api/nyx')
    expect(settings.models.keys.find((key: { name: string }) => key.name === 'OPENAI_API_KEY').configured).toBe(true)
    expect(JSON.stringify(settings)).not.toContain('fake-key-for-a-test')
    expect(await post('/api/nyx/test-model')).toMatchObject({ works: true, words: 'DeepSeek answers, and your key works.' })
    expect(await post('/api/nyx/test-model')).toMatchObject({ works: false, reason: expect.stringContaining('refused the key') })
    expect(await post('/api/nyx/key', { name: 'OPENAI_API_KEY', value: '' })).toMatchObject({ configured: false })
  })

  it('switches off what the owner never wants her to do, and on what they want', async () => {
    await boot()
    const { abilities } = await get('/api/abilities')
    const isOn = (all: { id: string, isOn: boolean }[], id: string): boolean | undefined => all.find(item => item.id === id)?.isOn
    expect(abilities.length).toBeGreaterThan(15)
    expect([isOn(abilities, 'mail'), isOn(abilities, 'computers')]).toEqual([true, false])
    expect(isOn((await post('/api/abilities', { id: 'mail', isOn: false })).abilities, 'mail')).toBe(false)
    expect(isOn((await post('/api/abilities', { id: 'computers', isOn: true })).abilities, 'computers')).toBe(true)
    expect(os.tools.list().map(({ name }) => name)).toEqual(expect.arrayContaining(['ssh_exec']))
    expect(os.tools.list().map(({ name }) => name)).not.toContain('mail_search')
    // What she can't be without has no switch, and neither has what isn't there.
    for (const body of [{ id: 'memory', isOn: false }, { id: 'nothing', isOn: false }, { id: 'mail' }, { id: 'mail', isOn: 'no' }, {}]) expect((await post('/api/abilities', body)).ok, JSON.stringify(body)).toBe(false)
    expect(isOn((await get('/api/abilities')).abilities, 'memory')).toBe(true)
  })

  it('asks the search service first that the owner put first', async () => {
    await boot()
    for (const name of ['TAVILY_API_KEY', 'EXA_API_KEY']) os.vault.setSecret(name, `a-key-for-${name}`)
    const first = (): string | undefined => os.abilities.slot('search')?.ready[0]?.id
    expect(first()).toBe('tavily')
    expect((await post('/api/slots/first', { slot: 'search', maker: 'exa' })).ok).not.toBe(false)
    expect(first()).toBe('exa')
    expect((await get('/api/nyx')).search.map((item: { id: string }) => item.id)[0]).toBe('exa')
    for (const body of [{ slot: 'search', maker: 'duckduckgo' }, { slot: 'search', maker: 'nobody' }, { slot: 'nothing', maker: 'exa' }, {}]) expect((await post('/api/slots/first', body)).ok, JSON.stringify(body)).toBe(false)
    expect(first()).toBe('exa')
  })

  it('searches the web on the owner\'s own server, and asks before an address could carry something away', async () => {
    const asked: string[] = []
    const searx = createServer((request, response) => {
      asked.push(request.url ?? '')
      response.end(JSON.stringify({ results: [{ title: 'Orchids', url: 'https://orchids.example/care', content: 'Water them once a week.' }] }))
    })
    await new Promise<void>(resolve => searx.listen(0, '127.0.0.1', resolve))
    try {
      await boot()
      const address = `http://127.0.0.1:${(searx.address() as AddressInfo).port}`
      expect((await post('/api/nyx/key', { name: 'SEARXNG_URL', value: 'my-server' })).ok).toBe(false)
      expect(await post('/api/nyx/key', { name: 'SEARXNG_URL', value: address })).toMatchObject({ configured: true })
      expect((await get('/api/nyx')).search.find((item: { id: string }) => item.id === 'searxng')).toEqual({ id: 'searxng', name: 'SEARXNG_URL', label: 'Your own SearXNG server', about: expect.stringContaining('private'), configured: true, isOptional: false, trouble: '' })
      expect(await post('/api/nyx/test-search')).toMatchObject({ works: true, with: 'your own search server' })

      const ctx = { sessionId: 's', actor: 'owner' as const }
      const codes: string[] = []
      os.kernel.on<{ code: string, reason: string }>('sentinel:approval-requested', ({ code, reason }) => {
        codes.push(reason)
        os.sentinel.decidePending(code, 'deny')
      })
      await os.tools.invoke('web_search', { query: 'orchids' }, ctx)
      expect(asked.at(-1)).toContain('q=orchids')
      await os.tools.invoke('memory_recall', { query: 'mother' }, ctx)
      const opened = await os.tools.invoke('web_fetch', { url: 'https://orchids.example/care?mother=Lan' }, ctx)
      expect(opened.ok).toBe(false)
      expect(codes).toEqual([expect.stringContaining('An address can carry data away')])
    } finally {
      searx.close()
    }
  })

  it('leads from a claim to the page that says it', async () => {
    const searx = createServer((_request, response) => { response.end(JSON.stringify({ results: [{ title: 'Orchids', url: 'https://orchids.example/care', content: 'Water them once a week.' }] })) })
    await new Promise<void>(resolve => searx.listen(0, '127.0.0.1', resolve))
    try {
      await boot([{ toolCalls: [{ name: 'web_search', arguments: { query: 'orchids' } }] }, { content: 'Once a week [s1].' }], { SEARXNG_URL: `http://127.0.0.1:${(searx.address() as AddressInfo).port}` })
      expect((await os.agent.chat({ message: 'How often do orchids need water?', sessionId: 'app-1' })).text).toBe('Once a week [s1](https://orchids.example/care).')
      const { messages } = await get('/api/conversation?sessionId=app-1')
      expect(messages.at(-1).content).toBe('Once a week [s1](https://orchids.example/care).')
      expect(messages.at(-2).content).toMatch(/"source":\s*"s1",\s*"url":\s*"https:\/\/orchids\.example\/care"/)
    } finally {
      searx.close()
    }
  })

  it('lets the owner change the last message, and tells her what is done already', async () => {
    const searx = createServer((_request, response) => {
      response.end(JSON.stringify({ results: [{ title: 'X', url: 'https://x.example', content: 'x' }] }))
    })
    await new Promise<void>(resolve => searx.listen(0, '127.0.0.1', resolve))
    try {
      await boot([
        { toolCalls: [{ name: 'web_search', arguments: { query: 'x' } }, { name: 'memory_remember', arguments: { content: 'Lunch is at noon', category: 'fact' } }] },
        { content: 'Noted: noon.' },
        { content: 'Noted: one.' },
        { content: 'Noted: two.' },
      ], { SEARXNG_URL: `http://127.0.0.1:${(searx.address() as AddressInfo).port}` })
      const finished = async (runId: string): Promise<void> => { await until('the answer', () => ['done', 'failed'].includes(os.agent.getRun(runId)?.status ?? '')) }
      const first = await post('/api/messages', { sessionId: 'app-1', text: 'Lunch is at noon', attachments: [{ kind: 'document', mimeType: 'text/plain', filename: 'menu.txt', dataBase64: Buffer.from('Soup').toString('base64') }] })
      await finished(first.runId)
      const [question] = (await get('/api/conversation?sessionId=app-1')).messages
      await finished((await post('/api/messages', { sessionId: 'app-1', text: 'Lunch is at one', replaces: question.id })).runId)

      const { messages } = await get('/api/conversation?sessionId=app-1')
      expect(messages.map((message: { role: string }) => message.role)).toEqual(['user', 'assistant'])
      expect(messages[0].content).toMatch(/^Lunch is at one\n\n\[Attached Document: menu\.txt/)
      expect(messages[0].context).toContain('you already used memory_remember')
      expect(messages[0].context).not.toContain('web_search')
      expect((await get('/api/sessions/search?q=noon')).hits).toEqual([])
      // That one is gone, so the new words count as a message of their own. None of them get lost.
      const late = await post('/api/messages', { sessionId: 'app-1', text: 'No, two', replaces: question.id })
      await finished(late.runId)
      expect((await get('/api/conversation?sessionId=app-1')).messages.map((message: { content: string }) => message.content.split('\n')[0])).toEqual(['Lunch is at one', 'Noted: one.', 'No, two', 'Noted: two.'])

      expect(await post('/api/sessions/rename', { id: 'app-1', title: '  Lunch  plans ' })).toMatchObject({ title: 'Lunch plans' })
      expect((await get('/api/sessions')).sessions[0].title).toBe('Lunch plans')
      expect((await post('/api/sessions/rename', { id: 'gone', title: 'x' })).ok).toBe(false)
    } finally {
      searx.close()
    }
  })

  it('says that a key is missing, before and after a message', async () => {
    await boot([], { DEEPSEEK_API_KEY: '', DEEPSEEK_BASE_URL: '' })
    expect((await get('/api/conversation?sessionId=app-1')).isKeyMissing).toBe(true)
    const { runId } = await post('/api/messages', { sessionId: 'app-1', text: 'Hi' })
    await until('the refusal', () => os.agent.getRun(runId)?.status === 'failed')
    expect(os.agent.getRun(runId)?.error).toContain('No model API key is configured')
    await post('/api/nyx/key', { name: 'DEEPSEEK_API_KEY', value: 'a-key' })
    expect((await get('/api/conversation?sessionId=app-1')).isKeyMissing).toBe(false)
  })

  it('shows, corrects and forgets what she remembers', async () => {
    await boot()
    const { memory } = await post('/api/memories/save', { content: 'Likes green tea', category: 'preference' })
    await post('/api/memories/save', { id: memory.id, content: 'Likes black tea', category: 'preference', pinned: true })
    const { memories } = await get('/api/memories?q=tea')
    expect(memories.map((item: { content: string, pinned: boolean }) => [item.content, item.pinned])).toEqual([['Likes black tea', true]])
    expect((await post('/api/memories/forget', { id: memories[0].id })).forgotten).toBe(true)
    expect((await get('/api/memories?q=tea')).memories).toEqual([])
    expect((await post('/api/memories/save', { content: '  ' })).ok).toBe(false)
  })

  it('hears and speaks through the owner\'s own speech server, without giving it a key', async () => {
    await boot([{ content: 'Two things.' }])
    expect((await post('/api/voice/transcribe', { audio: 'AAAA' })).ok).toBe(false)
    const heard: { path: string, auth: string | undefined, body: string }[] = []
    const speech = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      req.on('end', () => {
        heard.push({ path: req.url ?? '', auth: req.headers.authorization, body: Buffer.concat(chunks).toString('latin1') })
        res.end(req.url === '/v1/audio/transcriptions' ? JSON.stringify({ text: ' What is next? ' }) : 'sound')
      })
    })
    await new Promise<void>((resolve) => { speech.listen(0, '127.0.0.1', resolve) })
    const url = `http://127.0.0.1:${(speech.address() as AddressInfo).port}/v1`
    try {
      await post('/api/nyx/key', { name: 'OPENAI_API_KEY', value: 'fake-key-for-a-test' })
      expect((await post('/api/nyx/voice', { listenUrl: 'file:///etc/passwd', speakUrl: '' })).ok).toBe(false)
      expect((await post('/api/nyx/voice', { listenUrl: url, speakUrl: url })).ok).toBe(true)
      expect((await get('/api/nyx')).voice).toEqual({ canListen: true, canSpeak: true, listenUrl: url, speakUrl: url })
      // More than a minute of sound.
      const audio = Buffer.alloc(2_500_000, 1).toString('base64')
      expect(await post('/api/voice/transcribe', { audio, mimeType: 'audio/wav' })).toMatchObject({ text: 'What is next?' })
      expect(await post('/api/voice/speak', { text: 'Hello.' })).toMatchObject({ audio: Buffer.from('sound').toString('base64') })
    } finally {
      speech.close()
    }
    expect(heard.map(item => [item.path, item.auth])).toEqual([['/v1/audio/transcriptions', undefined], ['/v1/audio/speech', undefined]])
    expect(heard[0]?.body).toContain('voice.wav')

    const { voice } = await post('/api/voice/access', { start: true })
    const { runId } = await post('/api/messages', { text: 'What is next?', sessionId: 's', spoken: true, revision: voice.taskRevision })
    await until('she answers', () => os.agent.getRun(runId)?.status === 'done')
    expect(String(standin?.requests[0]?.messages[0]?.content)).toContain('Your answer is read aloud')
  })

  it('shows what waits, runs and is planned', async () => {
    await boot([{ toolCalls: [{ name: 'bash_exec', arguments: { command: 'echo hi' } }] }])
    const { runId } = await post('/api/messages', { text: 'Say hi', sessionId: 's' })
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    const now = await get('/api/activity')
    expect(now.approvals[0]).toMatchObject({ toolName: 'bash_exec' })
    expect(now.approvals[0].detail).toContain('echo hi')
    expect(now.runs[0]).toMatchObject({ id: runId, status: 'waiting', title: 'Say hi' })
    expect(now.spend.todayUsd).toBeGreaterThan(0)
    await post('/api/runs/stop', { runId })
    await until('the run stops', () => os.agent.getRun(runId)?.status === 'stopped')
    expect((await get('/api/activity')).approvals).toEqual([])
  })

  it('changes the daily limit from the next answer on, and keeps it', async () => {
    await boot([{ content: 'Hello.' }, { content: 'Hello again.' }])
    // Nobody asked for a limit, so there is none.
    expect((await get('/api/nyx')).models.dailyLimitUsd).toBe(0)
    for (const usd of ['', 'a lot', -1, 1e9]) expect((await post('/api/nyx/daily-limit', { usd })).ok).toBe(false)
    expect((await post('/api/nyx/daily-limit', { usd: '0.0000001' })).ok).toBe(true)
    // Even the first call must fit. No paid request may escape before the first usage report.
    await post('/api/messages', { text: 'Hi', sessionId: 's' })
    await until('the first call was blocked', () => os.agent.listRuns({ limit: 1 })[0]?.status === 'failed')
    expect(standin?.requests).toHaveLength(0)
    expect((await get('/api/conversation?sessionId=s')).problem).toContain('limit for the AI model is used up')
    await os.shutdown()
    await boot()
    expect((await get('/api/nyx')).models.dailyLimitUsd).toBe(0.0000001)
    await post('/api/messages', { text: 'Hi again', sessionId: 's' })
    await until('the next call was blocked after restart', () => os.agent.listRuns({ limit: 2 }).filter(run => run.status === 'failed').length === 2)
    expect(standin?.requests).toHaveLength(0)
    expect((await get('/api/conversation?sessionId=s')).problem).toContain('limit for the AI model is used up')

    expect((await post('/api/nyx/daily-limit', { usd: 0 })).ok).toBe(true)
    await post('/api/messages', { text: 'Now it fits', sessionId: 's' })
    await until('an answer after removing the limit', () => os.agent.listRuns({ limit: 1 })[0]?.status === 'done')
    expect(standin?.requests).toHaveLength(1)
    await os.shutdown()
    await boot()
    expect((await get('/api/nyx')).models.dailyLimitUsd).toBe(0)
  })

  it('lets the owner choose the domain, and tells the web server which one is hers', async () => {
    await boot([], { NYX_DOMAIN_IN_APP: 'true', NYX_PUBLIC_URL: 'http://localhost:3080' })
    const allowed = async (domain: string): Promise<number> => (await fetch(`${os.http.baseUrl}/api/address/allowed?domain=${domain}`)).status
    expect(await get('/api/address')).toMatchObject({ canChange: true, domain: '', url: 'http://localhost:3080' })
    expect(await allowed('')).toBe(404)
    for (const domain of ['nyx', '203.0.113.5', 'nyx example.com', 'nyx.example.com:99', '-a.example.com']) expect((await post('/api/address', { domain })).ok, domain).toBe(false)
    expect(await post('/api/address', { domain: ' https://Nyx.Example.com/chat ' })).toMatchObject({ domain: 'nyx.example.com', url: 'https://nyx.example.com' })
    expect(await allowed('nyx.example.com')).toBe(200)
    expect(await allowed('other.example.com')).toBe(404)
    expect((await fetch(`${os.http.baseUrl}/api/address`, { method: 'POST', body: '{"domain":"evil.example"}' })).status).toBe(401)

    await os.shutdown()
    await boot([], { NYX_DOMAIN_IN_APP: 'true', NYX_PUBLIC_URL: 'http://localhost:3080' })
    expect((await get('/api/address')).domain).toBe('nyx.example.com')
    expect(await post('/api/address', { domain: '' })).toMatchObject({ domain: '', url: 'http://localhost:3080' })
    expect(await allowed('nyx.example.com')).toBe(404)
  })

  it('leaves the address alone on a server whose web server doesn\'t ask her', async () => {
    await boot()
    expect((await post('/api/address', { domain: 'nyx.example.com' })).ok).toBe(false)
    expect(await get('/api/address')).toMatchObject({ canChange: false, domain: '', url: '' })
  })

  it('sends an alert with the question to a phone, and none for an answer that is being read', async () => {
    await boot([{ toolCalls: [{ name: 'bash_exec', arguments: { command: 'echo hi' } }] }, { content: 'Done.' }])
    const sent: Headers[] = []
    const push = vi.spyOn(network, 'guardedFetch').mockImplementation(async (_input, init) => {
      sent.push(new Headers(init.headers))
      return new Response(null, { status: 201 })
    })
    const keys = createECDH('prime256v1')
    expect((await post('/api/push/subscribe', {
      endpoint: 'https://push.example/phone',
      keys: { p256dh: keys.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') },
    })).ok).toBe(true)
    const { runId } = await post('/api/messages', { text: 'Say hi', sessionId: 's' })
    await until('the alert is sent', () => sent.length === 1)
    expect(push.mock.calls[0]?.[0].origin).toBe('https://push.example')
    expect(push.mock.calls[0]?.[1].redirect).toBe('manual')
    expect(push.mock.calls[0]?.[1].body).toBeInstanceOf(Uint8Array)
    expect(sent[0]?.get('urgency')).toBe('high')
    // A phone that is off gets the question later, for as long as it can be answered.
    expect(Number(sent[0]?.get('ttl'))).toBeGreaterThan(80_000)

    const reading = new AbortController()
    const stream = await fetch(`${os.http.baseUrl}/api/runs/stream?id=${runId}`, { headers, signal: reading.signal })
    await post('/api/approvals/decide', { code: os.sentinel.pendingApprovals()[0]?.code, decision: 'approve' })
    await stream.text()
    expect(sent).toHaveLength(1)
  })

  it('sends alerts over the line of the Android app, catches up after a gap, and takes back what is decided', async () => {
    const ask = { toolCalls: [{ name: 'bash_exec', arguments: { command: 'echo hi' } }] }
    await boot([ask, { content: 'Done.' }])
    expect((await fetch(`${os.http.baseUrl}/api/push/stream`)).status).toBe(401)
    /** The app's line: what came in, and the number of the last one. */
    const openLine = async (after?: string): Promise<{ got: { event: string, id: string, data: any }[], close: () => void }> => {
      const line = new AbortController()
      const got: { event: string, id: string, data: any }[] = []
      const response = await fetch(`${os.http.baseUrl}/api/push/stream`, { headers: { ...headers, ...(after === undefined ? {} : { 'last-event-id': after }) }, signal: line.signal })
      void (async () => {
        let unread = ''
        for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
          unread += chunk
          for (let end = unread.indexOf('\n\n'); end >= 0; end = unread.indexOf('\n\n')) {
            const [, id = '', event = '', data = ''] = /^id: (\d+)\nevent: (\w+)\ndata: (.+)$/.exec(unread.slice(0, end)) ?? []
            if (event !== '') got.push({ id, event, data: JSON.parse(data) })
            unread = unread.slice(end + 2)
          }
        }
      })().catch(() => undefined)
      await until('the line is open', () => got.some(item => item.event === 'ready'))
      return { got, close: () => { line.abort() } }
    }

    const first = await openLine()
    expect(await post('/api/push/test')).toMatchObject({ sent: 1 })
    await until('the test alert', () => first.got.length === 2)
    expect(first.got[1]).toMatchObject({ event: 'alert', data: { title: 'Alerts are on', tag: 'nyx-test' } })
    first.close()
    await until('the server notices', () => (os.web as any).pushHub.appLines.size === 0)

    await post('/api/messages', { text: 'Say hi', sessionId: 's' })
    await until('she asks', () => os.sentinel.pendingApprovals().length === 1)
    const code = os.sentinel.pendingApprovals()[0]?.code ?? ''
    const second = await openLine(first.got[1]?.id)
    expect(second.got.map(item => item.event)).toEqual(['alert', 'ready'])
    const tag = second.got[0]?.data.tag
    expect(tag).toMatch(/^approval-[A-Za-z0-9_-]{43}$/)
    expect(second.got[0]?.data).toEqual({ title: 'Nyx needs your answer', tag, body: 'Open Nyx to review the request.', url: '/activity' })
    expect(JSON.stringify(second.got)).not.toContain('echo hi')
    expect(tag).not.toBe(`approval-${code}`)
    await post('/api/approvals/decide', { code, decision: 'approve' })
    await until('the alert is taken back', () => second.got.some(item => item.event === 'gone'))
    expect(second.got.find(item => item.event === 'gone')?.data).toEqual({ tag })
    await until('her answer', () => second.got.some(item => item.data.title === 'Nyx answered'))
    second.close()

    // Somebody who starts now hears nothing of before, and one who comes back late gets no question that is decided.
    const third = await openLine()
    expect(third.got.map(item => item.event)).toEqual(['ready'])
    third.close()
    const late = await openLine(first.got[1]?.id)
    expect(late.got.filter(item => item.event === 'alert' && item.data.tag === tag)).toEqual([])
    late.close()
  })

  it('takes no token of a personal plan, also when an earlier version had that switched on', async () => {
    await boot([], { ANTHROPIC_OAUTH_TOKEN: 'oauth-token-123', NYX_ALLOW_PLAN_SIGN_IN: 'true' })
    os.kernel.require<SettingsStore>('settings').set('allowPlanSignIn', true)
    await os.shutdown()
    await boot([], { ANTHROPIC_OAUTH_TOKEN: 'oauth-token-123', NYX_ALLOW_PLAN_SIGN_IN: 'true' })
    expect(os.llm.isProviderConfigured('anthropic')).toBe(false)
    expect((await get('/api/nyx')).models.planSignIn).toBeUndefined()
    expect((await post('/api/nyx/key', { name: 'ANTHROPIC_OAUTH_TOKEN', value: 'new-token' })).error).toBe('That key can\'t be set here.')
    os.vault.setSecret('OPENAI_OAUTH_TOKEN', 'from-before')
    expect((await get('/api/keys')).keys).toContainEqual(expect.objectContaining({ name: 'OPENAI_OAUTH_TOKEN', label: 'An old plan sign-in, not used any more' }))
    expect((await post('/api/keys/remove', { name: 'OPENAI_OAUTH_TOKEN' })).ok).toBe(true)
  })

  it('adapts /api/nyx/model choices across configured providers', async () => {
    await boot([], { ANTHROPIC_API_KEY: 'ant-test-key' })
    const initial = await get('/api/nyx')
    expect(initial.models.providers.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining(['deepseek', 'anthropic']))
    expect(await post('/api/nyx/model', { provider: 'anthropic', choice: 'best' })).toMatchObject({ ok: true, provider: 'anthropic', choice: 'best' })
    expect(os.router.resolveRolePlan('coordinator').primaryRoute).toBe('anthropic/claude-opus-5-6')
    expect(await post('/api/nyx/model', { provider: 'anthropic', choice: 'fast' })).toMatchObject({ ok: true, provider: 'anthropic', choice: 'fast' })
    expect(os.router.resolveRolePlan('coordinator').primaryRoute).toBe('anthropic/claude-sonnet-5-6')
    expect((await get('/api/nyx')).models).toMatchObject({ activeProvider: 'anthropic', choice: 'fast' })
    // Whoever chose before the newest models came out still has that choice, and those models.
    for (const role of ['coordinator', 'architect', 'coder', 'researcher', 'companion'] as const) os.router.setRoleRoute(role, { primaryRoute: 'anthropic/claude-opus-5-5', fallbackRoute: 'anthropic/claude-sonnet-5-5' })
    expect((await get('/api/nyx')).models).toMatchObject({ activeProvider: 'anthropic', choice: 'best' })
    expect(os.router.resolveRolePlan('coordinator').primaryRoute).toBe('anthropic/claude-opus-5-5')
  })
})
