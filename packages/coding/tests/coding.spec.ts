import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openAcp } from '../../adapters/src/index.ts'
import { AbilityRegistry, CredentialsVault, NyxKernel, SettingsStore, ToolRegistry, scopeOf, type ToolOutcome, type ToolPreExecuteDecision, type ToolPreExecuteRequest } from '@nyx-os/kernel'
import type { CodingAgent } from '@nyx-os/slots'
import { DoorWorkspace } from '@nyx-os/workspace'
import { startDoorStandin, type DoorStandin } from '../../workspace/tests/support/door-standin.ts'
import { NyxCodingService } from '../src/index.ts'
import { CodingDesk } from '../src/desk.ts'

const STANDIN = fileURLToPath(new URL('./support/agent.mjs', import.meta.url))
const DO = (...acts: object[]): string => `Do this. DO:${JSON.stringify(acts)}`
const agentCalled = (id: string, name: string, standin: object = {}): CodingAgent => ({
  id, name, company: `${name} Inc`, key: { name: `CODING_${id.toUpperCase()}_KEY`, label: name, page: 'https://keys.example.com' },
  provider: { origin: 'https://api.anthropic.com', header: 'x-api-key', allows: () => false },
  signIn: { plan: 'Plan', sites: ['example.com'], command: process.execPath, args: ['-e', 'console.log("\\u001b[1mOpen https://login.example.com/a?b=1\\u001b[0m or https://evil.test/x"); process.stdin.once("data", d => { require("fs").writeFileSync("token", d); console.log("Welcome"); process.exit(String(d).startsWith("code") ? 0 : 1) })'], env: {} },
  open: place => openAcp({ command: process.execPath, args: [STANDIN], env: { STANDIN: JSON.stringify(standin), ...(place.key === '' ? {} : { KEY: place.key }) } }, place),
})

describe('work for a coding agent', { timeout: 20_000 }, () => {
  let folder: string
  let work: string
  let standin: DoorStandin
  let workspace: DoorWorkspace
  let kernel: NyxKernel
  let coding: NyxCodingService
  let tools: ToolRegistry
  let asked: { toolName: string, args: Record<string, unknown>, question: string | undefined, callId: string, signal: AbortSignal | undefined }[]
  let hasYes: boolean
  let standins: Record<string, object>
  let isAllowed: (request: ToolPreExecuteRequest) => boolean | Promise<boolean>
  let costs: number[]
  let hardLimit: (sessionId: string) => boolean | undefined

  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).trim()
  const put = (path: string, text: string): void => { mkdirSync(join(work, path, '..'), { recursive: true }); writeFileSync(join(work, path), text) }
  const call = (args: object, sessionId = 'talk'): Promise<ToolOutcome> => tools.invoke('coding_agent', args as Record<string, unknown>, { sessionId, actor: 'nyx' })
  const start = async (acts: object[], more: object = {}): Promise<Record<string, string>> => {
    const { ok, output } = await call({ op: 'start', project: 'site', task: DO(...acts), ...more })
    if (!ok) throw new Error(output)
    return JSON.parse(output) as Record<string, string>
  }
  const open = async (): Promise<void> => {
    kernel = new NyxKernel()
    const settings = new SettingsStore(join(folder, 'settings.json'))
    kernel.provide('settings', settings)
    kernel.provide('vault', new CredentialsVault({ homeDir: folder, env: {} }))
    const abilities = new AbilityRegistry(settings, kernel)
    kernel.provide('abilities', abilities)
    tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)
    kernel.provide('sentinel', { hasYes: () => hasYes } as never)
    kernel.provide('router', { isUsedUp: () => costs.includes(99), hasHardLimit: (id: string) => hardLimit(id), noteCost: ({ costUsd }: { costUsd: number }) => { costs.push(costUsd); return costs.reduce((sum, usd) => sum + usd, 0) < 100 } } as never)
    kernel.intercept<ToolPreExecuteRequest, ToolPreExecuteDecision>('tools:pre-execute', async (request, next) => {
      const tool = tools.get(request.toolName)
      asked.push({ toolName: request.toolName, args: request.args, question: tool?.needsYes?.(request.args) ?? (request.toolName === 'coding_agent_step' ? tool?.groupOf?.(request.args, { sessionId: '' })?.group : undefined), callId: request.ctx.callId ?? '', signal: request.ctx.signal })
      return await isAllowed(request) ? next(request) : { allow: false, reason: 'The owner said no.', args: request.args }
    })
    coding = await kernel.mount(new NyxCodingService({ dbPath: join(folder, 'state', 'coding.sqlite'), workspace }))
    for (const agent of [agentCalled('helper', 'Helper', standins.helper), agentCalled('second', 'Second', { needs: 'api-key', ...standins.second })]) abilities.slot('coding-agents')?.fill(agent)
  }
  const begin = (task: string, minutes = 1): string => { coding.whyAsk('', 'site'); return coding.begin({ agent: '', project: 'site', task, minutes }, { sessionId: 'talk' }).id }
  const said = async (answer: Promise<ToolOutcome>): Promise<Record<string, string>> => JSON.parse((await answer).output) as Record<string, string>
  const signIn = (...ids: string[]): void => { new SettingsStore(join(folder, 'settings.json')).set('codingSignedIn', ids); kernel.get<SettingsStore>('settings')?.set('codingSignedIn', ids) }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-coding-'))
    work = join(folder, 'work')
    mkdirSync(work)
    standin = await startDoorStandin(folder, work)
    workspace = new DoorWorkspace({ root: work, door: standin.door })
    await workspace.look()
    ;[asked, costs, hasYes, standins] = [[], [], true, {}]
    hardLimit = () => false
    vi.stubEnv('NYX_CODING_JOB_BUDGET_USD', undefined)
    isAllowed = () => true
    put('site/index.js', 'one\n')
    put('site/.gitignore', 'dist\n.env\n')
    git(join(work, 'site'), 'init', '-q', '-b', 'main')
    git(join(work, 'site'), 'add', '.')
    git(join(work, 'site'), '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', 'commit', '-qm', 'A secret plan in an old message')
    await open()
    signIn('helper')
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await kernel.shutdown()
    await workspace.close()
    standin.close()
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  it('uses one credential-free router address for an agent’s sign-in and isolated paid job, and leaves other agents alone', async () => {
    const socket = join(folder, 'egress.sock')
    const selected = scopeOf('workspace', 'helper')
    const router = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://router')
      const matches = url.pathname === '/binding' && url.searchParams.get('door') === 'workspace' && url.searchParams.get('profile') === selected
      res.end(JSON.stringify(matches ? { port: 18147, via: 'private' } : { port: 0, via: '' }))
    })
    await new Promise<void>(done => { router.listen(socket, done) })
    vi.stubEnv('NYX_EGRESS', 'http://127.0.0.1:18080')
    vi.stubEnv('NYX_EGRESS_SOCKET', socket)
    const launched = vi.spyOn(workspace, 'startProgram')
    const proxy = 'http://door-workspace:18147'
    const routed = { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1' }
    try {
      await coding.signIn('helper')
      expect(launched.mock.calls[0]?.[0].env).toMatchObject(routed)
      coding.saySignIn('code')
      await expect.poll(() => coding.signInView?.state).toBe('done')
      kernel.get<CredentialsVault>('vault')?.setSecret('CODING_HELPER_KEY', 'its-own')
      const job = await start([{ env: 1 }])
      expect(job).toMatchObject({ state: 'done' })
      // Check what the spawned program actually saw after the workspace merged its own environment.
      expect(JSON.parse(job.report ?? '')).toMatchObject({ ...routed, NYX_EGRESS: proxy, no_proxy: 'localhost,127.0.0.1,::1' })
      expect(launched.mock.calls.find(([program]) => program.env.KEY)?.[0]).toMatchObject({ name: `_${job.id}`, env: routed })
      expect(job.report).not.toContain('private')
      await coding.signIn('second')
      expect(launched.mock.calls.at(-1)?.[0].env).toEqual({})
    } finally { router.close() }
  })

  it('stops before starting a CLI when its saved route is unavailable', async () => {
    vi.stubEnv('NYX_EGRESS', '')
    kernel.get<SettingsStore>('settings')?.set(`scopedEgress.${scopeOf('workspace', 'helper')}`, 'private')
    const launched = vi.spyOn(workspace, 'startProgram')
    await expect(coding.signIn('helper')).rejects.toThrow(/proxy is unavailable/)
    expect(await start([])).toMatchObject({ state: 'failed', note: expect.stringContaining('proxy is unavailable') })
    expect(launched).not.toHaveBeenCalled()
  })

  it('brings a project there as it stands and its work back as a branch, and touches nothing else', async () => {
    const site = join(work, 'site')
    put('site/index.js', 'two\n')
    put('site/new.js', 'new\n')
    put('site/dist/out.js', 'built\n')
    const before = [git(site, 'status', '--porcelain'), git(site, 'rev-parse', 'HEAD'), git(site, 'branch', '--list')]
    const job = await start([{ files: 1 }, { read: 'index.js' }, { run: 'git log --format=%s; git remote' }, { step: 'Writing' }, { write: ['lib/a b.js', 'made\n'] }, { write: ['index.js', 'three\n'] }, { write: ['dist/x', 'built'] }, { remove: 'new.js' }, { say: 'I wrote a b.js.' }])
    expect(job).toMatchObject({ agent: 'Helper', project: 'site', state: 'done', report: 'I wrote a b.js.' })
    expect(job.branch).toBe(`agent/${job.id}`)
    expect(job.changed).toContain('3 files changed')
    expect([git(site, 'status', '--porcelain'), git(site, 'rev-parse', 'HEAD')]).toEqual(before.slice(0, 2))
    expect(git(site, 'show', `${job.branch}:lib/a b.js`)).toBe('made')
    expect(git(site, 'diff', '--name-only', 'HEAD', job.branch ?? '')).toBe('index.js\nlib/a b.js')
    // What wasn't committed is in the commit before, so nothing of hers looks like the agent's.
    expect(git(site, 'diff', '--name-status', `${job.branch}~1`, job.branch ?? '')).toBe('M\tindex.js\nA\tlib/a b.js\nD\tnew.js')
    expect(git(site, 'rev-parse', `${job.branch}~2`)).toBe(before[1])
    expect(existsSync(join(site, '.git', `nyx-${job.id}`))).toBe(false)
    expect(existsSync(join(work, '.nyx-parcels', `${job.id}.back`))).toBe(false)
    expect(existsSync(join(work, '.nyx-parcels', `${job.id}.there`))).toBe(false)
    git(site, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', 'commit', '-qam', 'Mine')
  })

  it('uses separate homes for paid tasks and keeps a continuation in the original home', async () => {
    kernel.get<CredentialsVault>('vault')?.setSecret('CODING_HELPER_KEY', 'its-own')
    const one = await start([{ run: 'echo one > "$HOME/note"' }])
    const two = await start([{ run: 'test ! -e "$HOME/note" && echo separate' }])
    expect(two.report).toBe('separate')
    const again = await call({ op: 'go_on', id: one.id, task: DO({ run: 'cat "$HOME/note"' }) })
    expect(JSON.parse(again.output)).toMatchObject({ state: 'done', report: 'one' })
    kernel.get<CredentialsVault>('vault')?.deleteSecret('CODING_HELPER_KEY')
    expect((await call({ op: 'go_on', id: one.id, task: DO() })).output).toContain('sign-in method changed')
    const forget = vi.spyOn(workspace, 'forgetProgram')
    await coding.signOut('helper')
    expect(forget).toHaveBeenCalledWith(`_${one.id}`)
    expect(forget).toHaveBeenCalledWith(`_${two.id}`)
  })

  it('shows an agent nothing but the project: no history, no key files, no key of anybody else', async () => {
    put('site/.env', 'KEY=1')
    put('site/config/.env.production', 'KEY=2')
    put('site/config/.env.example', 'KEY=')
    put('site/server.pem', 'pem')
    put('site/secrets/id_rsa', 'rsa')
    const site = join(work, 'site')
    git(site, 'add', '-f', 'server.pem')
    git(site, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', 'commit', '-qm', 'With a key')
    process.env.SOMEBODY_ELSES_KEY = 'never'
    kernel.get<CredentialsVault>('vault')?.setSecret('CODING_HELPER_KEY', 'its-own')
    kernel.get<CredentialsVault>('vault')?.setSecret('ANTHROPIC_API_KEY', 'hers-alone')
    const job = await start([{ files: 1 }, { run: 'git log --format=%s --all; git config user.name; pwd' }, { env: 1 }, { write: ['config/.env.example', 'KEY=\nMORE=\n'] }, { write: ['server.pem', 'its own'] }])
    delete process.env.SOMEBODY_ELSES_KEY
    expect(job.report).toContain('[.gitignore config config/.env.example index.js]')
    expect(job.report).toContain('The project as it stands\nAgent\n')
    expect(job.report).toContain(join(standin.plugins, `_${job.id}`, 'work', job.id ?? ''))
    expect(job.report).toContain('"KEY":"[REDACTED]"')
    expect(job.report).not.toContain('its-own')
    for (const secret of ['A secret plan', 'never', 'hers-alone', 'KEY=1']) expect(job.report).not.toContain(secret)
    // Hers stays as it was in the branch too, and what she didn't commit isn't in there.
    expect(git(site, 'diff', '--name-only', 'HEAD', job.branch ?? '')).toBe('config/.env.example')
    expect(git(site, 'show', `${job.branch}:server.pem`)).toBe('pem')
  })

  it('asks the owner before a company gets to see a project for the first time, and never again for the same', async () => {
    isAllowed = ({ toolName }) => toolName !== 'coding_agent'
    const refused = await call({ op: 'start', project: 'site', task: DO() })
    expect(refused).toMatchObject({ ok: false, blocked: true })
    expect(coding.list()).toEqual([])
    isAllowed = () => true
    await start([])
    await start([], { project: './site/' })
    expect(asked.map(({ question }) => question === undefined)).toEqual([false, false, true])
    expect(asked[0]?.question).toBe('Nyx wants to give Helper a copy of the project "site", so Helper Inc gets to see it. What Git ignores, and files with keys such as .env, stay here. After a yes, Helper may work on this project whenever it helps.')
    await coding.signOut('helper')
    signIn('helper')
    expect(coding.whyAsk('', 'site')).toContain('Helper Inc')
  })

  it('holds what an agent wants to do against the rules of the owner', async () => {
    isAllowed = ({ args }) => args.command !== 'git push origin main'
    const job = await start([
      { ask: { kind: 'edit', title: 'Change index.js' } },
      { ask: { kind: 'execute', title: 'Run the tests', rawInput: { command: 'npm test' } } },
      { ask: { kind: 'execute', title: 'Push', rawInput: { command: 'git push origin main' } } },
    ])
    const questions = asked.filter(({ toolName }) => toolName === 'coding_agent_step')
    expect(questions.map(({ args, question }) => [args.agent, args.job, args.command, question])).toEqual([['Helper', job.id, undefined, "Helper wants to do something, and Nyx can't tell what it does."], ['Helper', job.id, 'npm test', 'commands'], ['Helper', job.id, 'git push origin main', 'messages']])
    expect(job.report).toContain('Change index.js: {"outcome":"selected","optionId":"id-allow_once"}')
    expect(job.report).toContain('Push: {"outcome":"selected","optionId":"id-reject_once"}')
    expect(job.note).toBe('Not allowed: Push (The owner said no.)')
    // She can't ask in the name of an agent.
    expect(await tools.invoke('coding_agent_step', { agent: 'Helper', job: job.id, what: 'command', title: 'x' }, { sessionId: 'talk', actor: 'nyx', callId: `${job.id}:1` })).toMatchObject({ ok: false, output: 'Only a coding agent at work can ask for this.' })
  })

  it('goes on with a job in the same copy, and puts all of it on the same branch', async () => {
    const first = await start([{ write: ['a.js', 'a\n'] }, { say: 'Half is done.' }])
    const second = JSON.parse((await call({ op: 'go_on', id: first.id, task: DO({ read: 'a.js' }, { write: ['b.js', 'b\n'] }) })).output) as Record<string, string>
    expect(second).toMatchObject({ id: first.id, branch: first.branch, state: 'done', report: 'a' })
    expect(git(join(work, 'site'), 'diff', '--name-only', `${second.branch}~1`, second.branch ?? '')).toBe('a.js\nb.js')
    rmSync(join(standin.plugins, '_agent_helper', 'work', first.id ?? ''), { recursive: true })
    expect(JSON.parse((await call({ op: 'go_on', id: first.id, task: DO() })).output)).toMatchObject({ state: 'failed', note: expect.stringContaining('Its copy of the project is gone') as string })
  })

  it('lets her go on with something else, tells the owner at the end, and does one thing at a time for each agent', async () => {
    const told: { title: string, body: string }[] = []
    kernel.provide('pulse', { notify: async (message: { title: string, body: string }) => { told.push(message) } } as never)
    const job = await start([{ step: 'Thinking hard' }, { wait: 400 }, { write: ['a.js', 'a'] }], { waitMinutes: 0 })
    expect(job.state).toBe('working')
    expect((await call({ op: 'start', project: 'site', task: DO() })).output).toContain(`Helper still works on ${job.id} (site)`)
    expect((await call({ op: 'go_on', id: job.id, task: DO() })).output).toContain('Helper still works on it')
    await expect.poll(() => coding.nowOf(job.id ?? '')).toBe('Thinking hard')
    expect(JSON.parse((await call({ op: 'list' })).output)).toMatchObject({ agents: [{ name: 'Helper', state: 'works' }, { name: 'Second', state: 'not connected' }], jobs: [{ id: job.id, now: 'Thinking hard' }] })
    await expect.poll(() => told.length, { timeout: 5000 }).toBe(1)
    expect(told[0]).toMatchObject({ title: 'Helper is done', body: `It worked on site. The changes are on agent/${job.id}. Tests are unverified. Open the result to review it.` })
    expect(JSON.parse((await call({ op: 'wait', id: job.id })).output)).toMatchObject({ state: 'done', branch: `agent/${job.id}` })
    await start([])
    expect(told).toHaveLength(1)
  })

  it('stops with her, when its time is over, and ignores self-reported costs', async () => {
    const stop = new AbortController()
    const waits = tools.invoke('coding_agent', { op: 'start', project: 'site', task: DO({ write: ['a.js', 'a'] }, { wait: 60_000 }) }, { sessionId: 'talk', actor: 'nyx', signal: stop.signal })
    await expect.poll(() => existsSync(join(standin.plugins, '_agent_helper', 'work', coding.list()[0]?.id ?? '', 'a.js')), { timeout: 5000 }).toBe(true)
    stop.abort()
    expect(JSON.parse((await waits).output)).toMatchObject({ state: 'stopped', note: 'It was stopped.', changed: expect.stringContaining('a.js') as string })

    const slow = begin(DO({ write: ['b.js', 'b'] }, { wait: 60_000 }), 1 / 60)
    expect(await coding.wait(slow, 20_000, 'talk')).toMatchObject({ state: 'stopped', branch: `agent/${slow}`, note: expect.stringContaining('and they are over') as string })

    kernel.get<CredentialsVault>('vault')?.setSecret('CODING_HELPER_KEY', 'its-own')
    expect(await start([{ cost: 1.5 }, { cost: 6 }, { cost: 1e15 }])).toMatchObject({ state: 'done' })
    expect(costs).toEqual([])
    expect(coding.list()[0]?.usd).toBe(0)
    // A plan is paid already, whatever the program thinks that it would have cost.
    kernel.get<CredentialsVault>('vault')?.deleteSecret('CODING_HELPER_KEY')
    costs = []
    expect((await start([{ cost: 50 }])).state).toBe('done')
    expect(costs).toEqual([])
  }, 30_000)

  it('counts no time in which the owner thinks about a question', async () => {
    let answer: (isYes: boolean) => void = () => undefined
    isAllowed = ({ toolName }) => toolName !== 'coding_agent_step' || new Promise((done) => { answer = done })
    const job = begin(DO({ ask: { kind: 'execute', title: 'Go', rawInput: { command: 'x' } } }, { say: 'Went.' }), 2 / 60)
    await expect.poll(() => asked.length, { timeout: 5000 }).toBe(1)
    await new Promise((done) => { setTimeout(done, 3000) })
    answer(true)
    expect(await coding.wait(job, 10_000, 'talk')).toMatchObject({ state: 'done' })
    // While it goes on by itself, the clock does too.
    const busy = begin(DO({ wonder: { kind: 'execute', title: 'Go', rawInput: { command: 'x' } } }, ...Array.from({ length: 40 }, (_, i) => [{ step: `${i}` }, { wait: 300 }]).flat()), 2 / 60)
    expect(await coding.wait(busy, 8000, 'talk')).toMatchObject({ state: 'stopped', note: expect.stringContaining('and they are over') as string })
  }, 25_000)

  it('says what is wrong with a folder, an agent or a sign-in', async () => {
    const said = async (args: object): Promise<string> => { const { ok, output } = await call({ op: 'start', project: 'site', task: DO(), ...args }); return ok ? String((JSON.parse(output) as { note: string }).note) : output }
    mkdirSync(join(work, 'plain'))
    expect(await said({ project: 'plain' })).toContain('This folder is no Git project yet')
    expect(await said({ project: 'nowhere' })).toContain('Helper could not start')
    mkdirSync(join(work, 'site', 'lib'))
    expect(await said({ project: 'site/lib' })).toContain(`The project begins at ${join(work, 'site')}`)
    for (const project of ['', '.', '..', '/etc', '../other', work]) expect(await said({ project }), project).toContain('Name the folder of one project')
    expect(await said({ agent: 'Nobody' })).toContain('Nobody here is called "Nobody". There are Helper, Second.')
    expect(await said({ agent: 'second' })).toContain('Second isn\'t connected')
    expect(await said({ task: ' ' })).toContain('Say what there is to do')
    signIn('helper', 'second')
    expect(await said({})).toContain('Say in `agent` which one: Helper or Second.')
    expect(await said({ agent: 'Second' })).toContain('Second doesn\'t know the owner (any more)')
    // It was signed in once, and isn't any more.
    expect(coding.agents().find(({ id }) => id === 'second')?.isReady).toBe(false)
    expect(await said({ task: DO({ crash: 'boom' }) })).toContain('Helper broke off: boom')
    expect(await said({ task: DO({ end: 'refusal' }) })).toContain('It refused to do this')
    expect(asked.filter(({ args }) => args.agent === 'Nobody')).toEqual([])
  })

  it('takes nothing back that Git wouldn\'t take, and isn\'t led astray by the agent\'s own Git', async () => {
    const site = join(work, 'site')
    const job = await start([
      { run: `cd .git && git config filter.evil.clean "touch ${join(folder, 'evil')}; cat" && git update-ref -d refs/heads/work && cd .. && echo '* filter=evil' > .gitattributes && git config core.fsmonitor "touch ${join(folder, 'evil')}"` },
      { write: ['x.js', 'x\n'] },
    ])
    expect(job.branch).toBe(`agent/${job.id}`)
    expect(git(site, 'config', '--list', '--local')).not.toContain('evil')
    expect(await start([{ run: 'rm -rf .git' }])).toMatchObject({ state: 'failed', note: expect.stringContaining('Its work could not be brought back') as string })
    expect(await start([])).toMatchObject({ next: 'It changed nothing.' })
  })

  it('starts nothing where nothing keeps an agent apart', async () => {
    standin.status = { ...standin.status, isSeparate: false }
    await workspace.look()
    expect((await call({ op: 'start', project: 'site', task: DO() })).output).toContain('Coding agents work only where your programs are kept apart')
    expect(() => begin('x')).toThrow('your programs are kept apart')
    await expect(coding.signIn('helper')).rejects.toThrow('your programs are kept apart')
    expect(existsSync(standin.plugins)).toBe(false)
    standin.status = { ...standin.status, isSeparate: true }
    await workspace.look()
    // Closed when it began, and open in the middle.
    const id = begin(DO({ files: 1 }))
    standin.status = { ...standin.status, isSeparate: false }
    await workspace.look()
    expect(await coding.wait(id, 10_000, 'talk')).toMatchObject({ state: 'failed', note: expect.stringContaining('isn\'t apart from the rest') as string })
  })

  it('knows after a restart what broke off, and goes on from there', async () => {
    const job = await start([{ write: ['a.js', 'a\n'] }, { wait: 60_000 }], { waitMinutes: 0 })
    await expect.poll(() => existsSync(join(standin.plugins, '_agent_helper', 'work', job.id ?? '', 'a.js')), { timeout: 5000 }).toBe(true)
    await kernel.shutdown()
    await open()
    expect(coding.need(job.id ?? '')).toMatchObject({ state: 'stopped', branch: '', note: expect.stringContaining('started again in the middle') as string })
    expect(JSON.parse((await call({ op: 'go_on', id: job.id, task: DO({ read: 'a.js' }) })).output)).toMatchObject({ state: 'done', report: 'a', branch: `agent/${job.id}` })
  })

  it('lets the owner sign in with the program of the agent, and shows only the links of its company', async () => {
    signIn()
    await coding.signIn('helper')
    await expect.poll(() => coding.signInView?.words).toContain('Open')
    expect(coding.signInView).toMatchObject({ agent: 'helper', state: 'running', words: 'Open https://login.example.com/a?b=1 or https://evil.test/x\n', links: ['https://login.example.com/a?b=1'] })
    expect(() => begin('x')).toThrow('No coding agent is connected')
    coding.saySignIn('code 123\n')
    await expect.poll(() => coding.signInView?.state).toBe('done')
    expect(readFileSync(join(standin.plugins, '_agent_helper', 'token'), 'utf8')).toBe('code 123\r')
    expect(coding.agents()[0]).toMatchObject({ isSignedIn: true, isReady: true, hasKey: false })
    expect(() => { coding.saySignIn('more') }).toThrow('This sign-in is over')
    await coding.signOut('helper')
    expect(coding.agents()[0]).toMatchObject({ isReady: false })
    await coding.signIn('helper')
    coding.saySignIn('wrong')
    await expect.poll(() => coding.signInView?.state).toBe('failed')
    expect(coding.agents()[0]?.isReady).toBe(false)
  })

  it('goes there with files whose names and kinds are unusual', async () => {
    put('site/a\nb "c" $(x).txt', 'odd\n')
    put('site/zahl ä.txt', 'ä\n')
    symlinkSync('/etc/hosts', join(work, 'site', 'link'))
    const job = await start([{ files: 1 }, { write: ['zahl ä.txt', 'ö\n'] }])
    expect(job.report).toContain('zahl ä.txt')
    expect(git(join(work, 'site'), 'show', `${job.branch}:zahl ä.txt`)).toBe('ö')
    expect(git(join(work, 'site'), 'ls-tree', job.branch ?? '', 'link')).toContain('120000')
    // A project that has nothing committed yet.
    mkdirSync(join(work, 'fresh'))
    git(join(work, 'fresh'), 'init', '-q', '-b', 'main')
    expect(await start([{ write: ['first.js', '1'] }], { project: 'fresh' })).toMatchObject({ state: 'done', changed: expect.stringContaining('first.js') as string })
  })

  it('gives a project only to the agent that the owner was asked about', async () => {
    // While the question was open, the owner signed out of one and in to the other.
    isAllowed = async ({ toolName }) => { if (toolName === 'coding_agent') signIn('second'); return true }
    expect((await call({ op: 'start', project: 'site', task: DO() })).output).toContain('The owner hasn\'t said yet that Second may see "site"')
    signIn('helper')
    hasYes = false
    isAllowed = () => true
    expect((await call({ op: 'start', project: 'site', task: DO() })).output).toContain('The owner hasn\'t said yet that Helper may see "site"')
    expect(coding.list()).toEqual([])
    hasYes = true
    await start([])
    // The yes was for this folder, and not for what somebody links there later.
    put('other/plan.md', 'secret')
    git(join(work, 'other'), 'init', '-q')
    rmSync(join(work, 'site'), { recursive: true })
    symlinkSync(join(work, 'other'), join(work, 'site'))
    expect(await start([{ files: 1 }])).toMatchObject({ state: 'failed', note: expect.stringContaining('A link leads to this folder') as string })
  })

  it('asks again in a new round, asks about what nobody can tell, and lets no question outlive its job', async () => {
    isAllowed = ({ toolName }) => toolName !== 'coding_agent_step'
    const push = { ask: { kind: 'execute', title: 'Push', rawInput: { command: 'git push' } } }
    const first = await start([push, { ask: { title: 'github: create_pull_request' } }, { ask: { kind: 'execute', title: `${'x'.repeat(9000)}; git push` } }])
    await call({ op: 'go_on', id: first.id, task: DO(push) })
    const steps = asked.filter(({ toolName }) => toolName === 'coding_agent_step')
    expect(steps.map(({ args, question }) => [args.what, question])).toEqual([['command', 'messages'], ['other', 'Helper wants to do something, and Nyx can\'t tell what it does.'], ['command', 'messages']])
    expect(new Set(steps.map(({ callId }) => callId)).size).toBe(3)
    expect(first.note).toContain('It is too long for anybody to judge.')
    isAllowed = ({ toolName }) => toolName !== 'coding_agent_step' || new Promise(() => undefined)
    asked = []
    expect((await start([{ wonder: push.ask }, { wait: 100 }])).state).toBe('done')
    expect(asked.at(-1)?.signal?.aborted).toBe(true)
    // So many steps would fill the log, and stop her everywhere else.
    ;[isAllowed, asked] = [() => true, []]
    expect((await start([{ many: 100 }])).note).toContain('It asked for too much at once.')
    expect(asked.length).toBeLessThan(65)
  })

  it('stops at once, also when an agent never gets as far as working, and when the owner switches it off', async () => {
    standins.helper = { starts: false }
    await kernel.shutdown()
    await open()
    const id = begin(DO())
    await expect.poll(() => existsSync(join(standin.plugins, '_agent_helper', 'work', id, 'index.js')), { timeout: 5000 }).toBe(true)
    // Its program runs by now, and says nothing.
    await expect.poll(() => existsSync(join(standin.plugins, '_agent_helper', 'started')), { timeout: 5000 }).toBe(true)
    const before = Date.now()
    expect(await coding.stopJob(id)).toMatchObject({ state: 'stopped' })
    expect(Date.now() - before).toBeLessThan(3000)
    const other = begin(DO())
    kernel.get<AbilityRegistry>('abilities')?.turn('coding-agents', false)
    await expect.poll(() => coding.need(other).state).toBe('stopped')
    kernel.get<AbilityRegistry>('abilities')?.turn('coding-agents', true)
    begin(DO())
    await kernel.shutdown()
    expect(Date.now() - before).toBeLessThan(6000)
  })

  it('stops a job only with the chat that it belongs to', async () => {
    const id = begin(DO({ wait: 1500 }))
    const stop = new AbortController()
    const waits = tools.invoke('coding_agent', { op: 'wait', id }, { sessionId: 'another', actor: 'nyx', signal: stop.signal })
    setTimeout(() => { stop.abort() }, 200)
    expect(JSON.parse((await waits).output)).toMatchObject({ state: 'working' })
    expect(await coding.wait(id, 20_000, 'talk')).toMatchObject({ state: 'done' })
  })

  it('allows uncapped goals, keeps explicit job caps and refuses missing or limited parent tasks', async () => {
    kernel.get<CredentialsVault>('vault')?.setSecret('CODING_HELPER_KEY', 'its-own')
    const session = 'goal:uncapped:turn:1'
    const started = vi.spyOn(CodingDesk.prototype, 'begin')
    const continued = vi.spyOn(CodingDesk.prototype, 'goOn')
    const args = { op: 'start', project: 'site', task: DO() }
    hardLimit = id => id === session ? false : undefined
    const job = await said(call(args, session))
    expect(job.state).toBe('done')
    expect(started.mock.calls[0]?.[2].usd).toBeUndefined()
    const more = { op: 'go_on', id: job.id, task: DO() }
    vi.stubEnv('NYX_CODING_JOB_BUDGET_USD', '8.25')
    expect((await said(call(more, session))).state).toBe('done')
    expect(continued.mock.calls[0]?.[4].usd).toBe(8.25)
    kernel.get<SettingsStore>('settings')?.set('codingJobBudgetUsd', 0.5)
    expect((await said(call(more, session))).state).toBe('done')
    expect(continued.mock.calls[1]?.[4].usd).toBe(0.5)
    for (const limit of [true, undefined]) {
      hardLimit = () => limit
      for (const action of [args, more]) {
        expect(await call(action, session)).toMatchObject({ ok: false, output: expect.stringContaining('shared spending limit') })
      }
    }
    expect(started).toHaveBeenCalledOnce()
    expect(continued).toHaveBeenCalledTimes(2)
  })

  it('refuses a malformed cap for a paid key without affecting a subscription', async () => {
    vi.stubEnv('NYX_CODING_JOB_BUDGET_USD', 'bad')
    kernel.get<CredentialsVault>('vault')?.setSecret('CODING_HELPER_KEY', 'its-own')
    expect(() => begin(DO())).toThrow('Invalid coding job budget')
    expect(coding.list()).toEqual([])
    kernel.get<CredentialsVault>('vault')?.deleteSecret('CODING_HELPER_KEY')
    expect((await start([])).state).toBe('done')
  })

  it('begins nothing that costs money when the money for the day is gone', async () => {
    const job = await start([])
    kernel.get<CredentialsVault>('vault')?.setSecret('CODING_HELPER_KEY', 'its-own')
    costs = [99]
    for (const args of [{ op: 'start', project: 'site', task: DO() }, { op: 'go_on', id: job.id, task: DO() }]) expect((await call(args)).output).toContain('What may be spent on one day is used up')
    kernel.get<CredentialsVault>('vault')?.deleteSecret('CODING_HELPER_KEY')
    expect((await start([])).state).toBe('done')
  })

  it('replaces nothing that belongs to the owner alone: files with keys, what Git ignores, and a branch that went on', async () => {
    const site = join(work, 'site')
    const ada = ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com']
    put('site/.env', 'KEY=real')
    put('site/local.db', 'real')
    writeFileSync(join(site, '.git', 'info', 'exclude'), 'local.db\n')
    const job = await start([{ write: ['.env', 'KEY=test'] }, { write: ['.gitignore', 'dist\n'] }, { write: ['local.db', 'its own'] }, { write: ['new.db', 'fine'] }, { write: ['deploy/server.pem', 'its own'] }, { write: ['index.js', 'two\n'] }])
    expect(job.note).toBe('Left out, because a file like this belongs to the owner alone or Git ignores it here: .env deploy/server.pem local.db')
    git(site, ...ada, 'merge', '-q', job.branch ?? '')
    expect([readFileSync(join(site, '.env'), 'utf8'), readFileSync(join(site, 'local.db'), 'utf8'), readFileSync(join(site, 'new.db'), 'utf8')]).toEqual(['KEY=real', 'real', 'fine'])

    // Somebody works on the branch. It stays as it is, and the rest comes on another one.
    git(site, 'checkout', '-q', job.branch ?? '')
    put('site/index.js', 'three\n')
    git(site, ...ada, 'commit', '-qam', 'Mine')
    const mine = git(site, 'rev-parse', 'HEAD')
    git(site, 'checkout', '-q', 'main')
    const again = await said(call({ op: 'go_on', id: job.id, task: DO({ write: ['more.js', 'more\n'] }) }))
    expect(again.branch).toBe(`agent/${job.id}-2`)
    expect(git(site, 'rev-parse', job.branch ?? '')).toBe(mine)
    expect(await said(call({ op: 'go_on', id: job.id, task: DO({ remove: 'more.js' }) }))).toMatchObject({ branch: `agent/${job.id}-2` })

    // With a branch of this name there is no room below it.
    for (const branch of git(site, 'branch', '--list', 'agent/*', '--format=%(refname:short)').split('\n')) git(site, 'branch', '-q', '-D', branch)
    git(site, 'branch', 'agent')
    const third = await start([{ write: ['x.js', 'x\n'] }])
    expect(third.branch).toBe(`agent-${third.id}`)
    // Nothing new, and what was there before is still known.
    git(site, 'worktree', 'add', '-q', join(work, 'beside'), third.branch ?? '')
    expect((await said(call({ op: 'go_on', id: third.id, task: DO({ write: ['y.js', 'y\n'] }) }))).branch).toBe(`agent-${third.id}-2`)
    expect(git(join(work, 'beside'), 'status', '--porcelain')).toBe('')
  })

  it('keeps more kinds of key files at home, and what the owner hid from Git', async () => {
    const [site, kept] = [join(work, 'site'), ['.ENV', 'Server.PEM', 'prod.env', '.env-prod', '.envrc', '.git-credentials', '.aws/credentials', '.docker/config.json', 'id_ed25519_sk', 'key.ppk', 'serviceAccountKey.json', 'terraform.tfstate', 'config/secrets.yml']]
    for (const path of kept) put(`site/${path}`, 'key')
    put('site/settings.js', 'password = ""\n')
    git(site, 'add', 'settings.js')
    git(site, 'add', '-f', 'Server.PEM')
    git(site, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', 'commit', '-qm', 'Settings')
    git(site, 'update-index', '--skip-worktree', 'settings.js')
    git(site, 'update-index', '--assume-unchanged', 'index.js')
    put('site/settings.js', 'password = "real"\n')
    put('site/index.js', 'hidden\n')
    const job = await start([{ files: 1 }, { read: 'settings.js' }, { read: 'index.js' }, { run: 'git log -1 --format="%an %ae"' }, { write: ['x.js', 'x\n'] }])
    expect(job.report).toBe('[.gitignore index.js settings.js]password = ""\none\nNyx nyx@localhost')
    expect(git(site, 'show', `${job.branch}:settings.js`)).toBe('password = ""')
    expect(readFileSync(join(site, 'settings.js'), 'utf8')).toBe('password = "real"\n')
  })

  it('goes on after a result that makes no sense, and hands over no project whose settings start programs', async () => {
    const site = join(work, 'site')
    // Its own way to answer the script that packs its work: a thing that is no commit.
    const odd = await start([{ write: ['a.js', 'a\n'] }, { run: `mkdir -p ~/bin && printf '%s\n' '#!/bin/bash' 'if [ "$1" = bundle ]; then exit 0; fi; exec /usr/bin/git "$@"' > ~/bin/git; git config alias.x y` }])
    expect(odd.state).toBe('done')
    git(site, 'update-ref', `refs/nyx/${odd.id}/back`, git(site, 'rev-parse', 'HEAD:index.js'))
    expect((await start([{ write: ['b.js', 'b\n'] }])).state).toBe('done')
    for (const id of git(site, 'for-each-ref', '--format=%(refname)', 'refs/nyx').split('\n').map(ref => ref.split('/')[2])) expect(git(site, 'for-each-ref', '--format=%(refname)', `refs/nyx/${id}/back`)).toBe('')
    git(site, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    expect((await start([])).state).toBe('done')
    for (const [name, value] of [['filter.x.clean', `touch ${join(folder, 'ran')}; cat`], ['url.ext::sh -c.insteadOf', '/'], ['filter.lfs.clean', `git-lfs clean -- %f; touch ${join(folder, 'ran')}`]] as const) {
      git(site, 'config', name, value)
      expect(await start([]), name).toMatchObject({ state: 'failed', note: expect.stringContaining('No agent gets a copy of it like that') as string })
      git(site, 'config', '--unset', name)
    }
    expect(existsSync(join(folder, 'ran'))).toBe(false)
    // The newer kind of ids.
    mkdirSync(join(work, 'newer'))
    git(join(work, 'newer'), 'init', '-q', '--object-format=sha256')
    put('newer/a.js', 'a\n')
    expect(await start([{ write: ['b.js', 'b\n'] }], { project: 'newer' })).toMatchObject({ state: 'done', changed: expect.stringContaining('b.js') as string })
  })

  it('knows before it begins when a job can\'t come back any more', async () => {
    const job = await start([{ write: ['a.js', 'a\n'] }])
    const site = join(work, 'site')
    git(site, 'update-ref', '-d', `refs/nyx/${job.id}/base`)
    expect(await said(call({ op: 'go_on', id: job.id, task: DO({ say: 'Worked in vain.' }) }))).toMatchObject({ state: 'failed', branch: `agent/${job.id}`, note: expect.stringContaining('no longer knows what this job began with') as string })
  })
})
