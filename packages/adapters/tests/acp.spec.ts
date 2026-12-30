import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NotSignedInError, type AgentAtWork, type AgentEvent, type AgentStep, type ProgramCall, type ProgramLine } from '../../slots/src/index.ts'
import { CODING_AGENTS, legacyGemini, openAcp, type AcpOptions } from '../src/index.ts'
import { antigravity, claudeCode } from '../src/coding/agents.ts'
import { agy } from '../src/coding/antigravity.ts'
import { freehandAcp } from '../src/coding/freehand.ts'

const STANDIN = fileURLToPath(new URL('../../coding/tests/support/agent.mjs', import.meta.url))
const DO = (...acts: object[]): string => `Do this. DO:${JSON.stringify(acts)}`

describe('the Agent Client Protocol', () => {
  let folder: string
  let heard: AgentEvent[]
  let steps: AgentStep[]
  let answer: (step: AgentStep) => Promise<boolean>
  let programs: ProgramLine[]
  let calls: ProgramCall[]
  let told = ''

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-acp-'))
    ;[heard, steps, programs, calls] = [[], [], [], []]
    answer = async () => true
    told = ''
  })
  afterEach(() => {
    for (const program of programs) program.kill()
    rmSync(folder, { recursive: true, force: true })
  })

  const start = async (call: ProgramCall): Promise<ProgramLine> => {
    calls.push(call)
    const child = spawn(call.command, call.args, { cwd: folder, env: { PATH: process.env.PATH ?? '', ...call.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    const program: ProgramLine = {
      stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: () => { child.kill() },
      ended: new Promise((done) => { child.once('error', (error) => { done({ code: 127, problem: error.message }) }); child.once('close', (code) => { done({ code: code ?? 137 }) }) }),
    }
    const write = child.stdin.write.bind(child.stdin) as (words: string) => boolean
    child.stdin.write = ((words: string) => { told += words; return write(words) }) as typeof child.stdin.write
    programs.push(program)
    return program
  }
  const open = (standin: object = {}, options: Partial<AcpOptions> = {}, key = '', continuity = {}): Promise<AgentAtWork> => openAcp(
    { command: process.execPath, args: [STANDIN], env: { STANDIN: JSON.stringify(standin), ...(key === '' ? {} : { KEY: key }) }, ...options },
    { folder, key, keyAddress: '', continuity, usd: 5, start, heard: (event) => { heard.push(event) }, mayI: (step) => { steps.push(step); return answer(step) } },
  )
  const said = (): string => heard.map(event => event.is === 'says' ? event.text : '').join('')
  const never = new AbortController().signal

  it('continues a confirmed native session, checks mode again and drops any history replay', async () => {
    const continuity = {}
    const next = async (changes: object = {}) => open({ resume: true, ...changes }, { mode: 'default' }, '', continuity)
    const first = await next()
    expect(first.resumed).toBe(false)
    await first.work(DO({ say: 'first' }), never)
    await first.close()
    told = ''
    const again = await next()
    expect(again.resumed).toBe(true)
    expect(told).toContain('session/resume')
    expect(told).toContain('session/set_mode')
    expect(told).not.toContain('session/new')
    await again.work(DO({ say: 'second' }), never)
    await again.close()
    expect(said()).toBe('firstsecond')
    expect((await next({ build: '2' })).resumed).toBe(false)
  })

  it('never resumes without negotiation or after an unconfirmed finish', async () => {
    const continuity = {}
    for (const opts of [{ resume: false }, { resume: true }, { resume: true }]) {
      const agent = await open(opts, {}, '', continuity)
      expect(agent.resumed).toBe(false)
      await expect(agent.work(DO({ end: 'unknown' }), never)).rejects.toThrow('did not confirm')
      await agent.close()
    }
    expect(told).not.toContain('session/resume')
  })

  it('allows a new session only on definitive absence and never resends a task', async () => {
    for (const options of [{ failedResume: -32002 }, { failedResume: -32000 }, { wrongSession: true }, { resume: false }]) {
      const handle = {}
      const first = await open({ resume: true }, {}, '', handle)
      await first.work(DO(), never)
      await first.close()
      told = ''
      const next = open({ resume: true, ...options }, {}, '', handle)
      if (options.failedResume === -32002 || options.resume === false) {
        const fresh = await next
        expect(fresh.resumed).toBe(false)
        expect(told).toContain('session/new')
        await fresh.close()
      } else {
        await expect(next).rejects.toThrow()
        expect(told).not.toContain('session/new')
      }
      expect(told).not.toContain('session/prompt')
    }
  })

  it('gives a task, hears what is said and done, and sets the mode in which the agent asks', async () => {
    const agent = await open({ echo: true }, { mode: 'default' })
    expect(await agent.work(DO({ step: 'Reading a file' }, { cost: 0.25 }), never)).toBe('done')
    expect(said()).toMatch(/^default Do this\./)
    expect(heard).toContainEqual({ is: 'step', title: 'Reading a file' })
    expect(heard).toContainEqual({ is: 'cost', usd: 0.25 })
    // What it said before the session was open is nothing for this task.
    for (const [end, is] of [['refusal', 'refused'], ['max_tokens', 'ran-out'], ['max_turn_requests', 'ran-out']] as const) expect(await agent.work(DO({ end }), never)).toBe(is)
    await agent.close()
  })

  it('says yes only for one time, and no in the way that the agent offers', async () => {
    const agent = await open()
    answer = async ({ command }) => command !== 'git push'
    await agent.work(DO(
      { ask: { kind: 'execute', title: 'Run tests', rawInput: { command: 'npm test' } } },
      { ask: { kind: 'execute', title: 'Push', rawInput: { command: ['git', 'push'] } } },
      { ask: { kind: 'edit', title: 'Change a.ts' } },
      { ask: { kind: 'fetch', title: 'Open a page' } },
      { ask: { kind: 'execute', title: 'rm -r build' } },
      { ask: { title: 'Always only', kinds: ['allow_always', 'reject_always'] } },
    ), never)
    expect(steps).toEqual([
      { what: 'command', title: 'Run tests', command: 'npm test' },
      { what: 'command', title: 'Push', command: 'git push' },
      { what: 'other', title: 'Change a.ts', command: '' },
      { what: 'other', title: 'Open a page', command: '' },
      { what: 'command', title: 'rm -r build', command: 'rm -r build' },
      { what: 'other', title: 'Always only', command: '' },
    ])
    expect(said()).toContain('Run tests: {"outcome":"selected","optionId":"id-allow_once"}')
    expect(said()).toContain('Push: {"outcome":"selected","optionId":"id-reject_once"}')
    // A yes for all times is none that she gives.
    expect(said()).toContain('Always only: {"outcome":"cancelled"}')
    await agent.close()
  })

  it('denies out-of-copy requests and asks about a file even when the agent labels the step as local', async () => {
    const agent = await open()
    await agent.work(DO(
      { ask: { kind: 'edit', title: 'External', rawInput: { file_path: '../other/file' } } },
      { ask: { kind: 'move', title: 'Outside', locations: [{ path: '/another/project' }] } },
      { ask: { kind: 'edit', title: 'Inside', rawInput: { path: 'a.ts' } } },
      { ask: { kind: 'read', title: 'Ambiguous', toolCallId: '' } },
    ), never)
    expect(steps).toHaveLength(1)
    expect(steps[0]).toMatchObject({ what: 'other', title: expect.stringContaining('a.ts') })
    for (const title of ['External', 'Outside', 'Ambiguous']) expect(said()).toContain(`${title}: {"outcome":"selected","optionId":"id-reject_once"}`)
    await agent.close()
  })

  it('judges a step by all that it was told about it, and never by a piece', async () => {
    const agent = await open()
    const long = `${'x'.repeat(30_000)}; git push`
    await agent.work(DO(
      // Some only name the step when they ask, and said before what it is.
      { update: { sessionUpdate: 'tool_call', toolCallId: 'n1', title: 'Push', kind: 'execute', rawInput: {} } }, { update: { sessionUpdate: 'tool_call_update', toolCallId: 'n1', rawInput: { command: 'git push origin main' } } }, { ask: { toolCallId: 'n1' } },
      { ask: { toolCallId: 'n2', kind: 'execute', title: long } },
      { ask: { toolCallId: 'n3', kind: 'edit', title: 'Edit', rawInput: { cmd: 'git push' } } },
      { ask: { toolCallId: 'n4', kind: 'fetch', title: 'Read it', rawInput: { url: 'https://docs.example.com/a', prompt: 'What is it?' } } },
      { ask: { toolCallId: 'n5', kind: 'other', title: 'github: create_pull_request', rawInput: { title: 'Mine' } } },
      { ask: { toolCallId: 'n6' } },
    ), never)
    expect(steps).toEqual([
      { what: 'command', title: 'Push', command: 'git push origin main' },
      { what: 'command', title: long, command: long },
      { what: 'command', title: 'Edit', command: 'git push' },
      { what: 'command', title: 'Read it', command: 'curl https://docs.example.com/a' },
      { what: 'other', title: 'github: create_pull_request\n{"title":"Mine"}', command: '' },
      { what: 'other', title: 'something that it doesn\'t name', command: '' },
    ])
    await agent.close()
  })

  it('isn\'t brought down by what an agent makes up', async () => {
    const deep = `${'['.repeat(20_000)}${']'.repeat(20_000)}`
    const agent = await open()
    await agent.work(DO(
      { raw: `{"id":${deep},"method":"x"}` }, { raw: `{"id":{"a":1},"method":"x"}` }, { raw: `{"id":"${'i'.repeat(300)}","method":"x"}` },
      { raw: `{"id":7000,"method":"session/request_permission","params":{"sessionId":"session-1","toolCall":{"kind":"edit"},"options":[{"kind":"allow_once","optionId":${deep}}]}}` },
      { say: 'Still here.' },
    ), never)
    expect(said()).toBe('Still here.')
    expect(told.split('\n').filter(line => !line.includes('session/prompt')).join('\n')).not.toMatch(/\[\[|"a":1|iii/)
    await expect.poll(() => told).toContain('{"jsonrpc":"2.0","id":7000,"result":{"outcome":{"outcome":"cancelled"}}}')
    await agent.close()
    // It asks without an end and never reads an answer.
    const flood = await open()
    answer = async () => false
    await expect(flood.work(DO({ flood: [40_000, 200] }), never)).rejects.toThrow('It doesn\'t read what it is told.')
    const silent = await open()
    answer = () => new Promise(() => undefined)
    steps = []
    await silent.work(DO({ flood: [400, 10] }, { wait: 200 }), never)
    expect(steps).toHaveLength(16)
    await silent.close()
  })

  it('doesn\'t begin when nobody can tell in which mode it works', async () => {
    await expect(open({ hasNoModes: true }, { mode: 'default' })).rejects.toThrow('doesn\'t say in which mode')
    const agent = await open({ hasNoModes: true })
    await agent.close()
  })

  it('prefers ACP configOptions and verifies the selected permission mode before sending a task', async () => {
    const config = [{ group: 'modes', options: [{ value: 'default' }, { value: 'auto' }] }]
    const agent = await open({ config, hasNoModes: true, echo: true }, { mode: 'default' })
    await agent.work(DO(), never)
    expect(said()).toMatch(/^default /)
    expect(told).toContain('"configId":"agent-mode","value":"default"')
    expect(told).not.toContain('session/set_mode')
    await agent.close()
    await expect(open({ config, ignoreSwitch: true }, { mode: 'default' })).rejects.toThrow('did not confirm')
    await expect(open({ config: [{ value: 'auto' }] }, { mode: 'default' })).rejects.toThrow('does not offer')
  })

  it('offers neither files nor a terminal, and hears no other session', async () => {
    const agent = await open()
    await agent.work(DO(
      { call: ['fs/read_text_file', { sessionId: 'session-1', path: '/etc/passwd' }] }, { call: ['terminal/create', { sessionId: 'session-1', command: 'id' }] },
      { raw: JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'other', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'From elsewhere' } } } }) },
      { raw: 'no json' }, { raw: '7' }, { raw: '{"id":999,"result":{}}' },
      { cost: -5 },
    ), never)
    expect(said().match(/Nyx offers nothing like this/g)).toHaveLength(2)
    expect(said()).not.toContain('From elsewhere')
    expect(heard.some(({ is }) => is === 'cost')).toBe(false)
    await agent.close()
  })

  it('stops: open questions are called off, a late yes counts for nothing, and who doesn\'t listen is ended', async () => {
    const agent = await open()
    let late: (isYes: boolean) => void = () => undefined
    answer = () => new Promise((done) => { late = done })
    const stop = new AbortController()
    const work = agent.work(DO({ ask: { kind: 'execute', title: 'Wait', rawInput: { command: 'x' } } }, { say: 'It went on.' }), stop.signal)
    await expect.poll(() => steps.length).toBe(1)
    stop.abort()
    late(true)
    expect(await work).toBe('stopped')
    expect(told).toContain('"outcome":"cancelled"')
    expect(said()).toBe('')
    expect(await agent.work(DO({ say: 'No' }), stop.signal)).toBe('stopped')
    await agent.close()
  })

  it('knows when the owner isn\'t known to it, and hands over a key where the agent wants it so', async () => {
    await expect(open({ needs: 'api-key' })).rejects.toThrow(NotSignedInError)
    await expect(open({ needs: 'api-key' }, { keyMethod: 'api-key' })).rejects.toThrow(NotSignedInError)
    const agent = await open({ needs: 'api-key' }, { keyMethod: 'api-key' }, 'its-key')
    expect(await agent.work(DO(), never)).toBe('done')
    await agent.close()
  })

  it('says why it can\'t start or broke off', async () => {
    await expect(open({}, { command: 'no-such-agent' })).rejects.toThrow('ENOENT')
    await expect(open({ version: 2 })).rejects.toThrow('another version')
    const agent = await open()
    await expect(agent.work(DO({ crash: 'out of memory' }), never)).rejects.toThrow('out of memory')
    await expect(agent.work(DO(), never)).rejects.toThrow('out of memory')
    const loud = await open()
    await expect(loud.work(DO({ raw: 'x'.repeat(1000) }, { run: 'head -c 3000000 /dev/zero | tr "\\0" x >&2' }), never)).resolves.toBe('done')
    await loud.close()
  })

  it('limits each coding credential to model requests for that service', () => {
    for (const { id, provider } of [...CODING_AGENTS, legacyGemini]) {
      const path = id === 'claude' || id === 'freehand' ? '/v1/messages' : id === 'codex' ? '/v1/responses' : '/v1beta/models/gemini-flash:streamGenerateContent'
      expect(provider?.allows('POST', path), id).toBe(true)
      expect(provider?.allows('GET', path), id).toBe(false)
      expect(provider?.allows('POST', '/v1/files'), id).toBe(false)
      expect(provider?.allows('DELETE', '/v1/models'), id).toBe(false)
    }
  })

  it('starts each real agent as its maker says, with its own key and nothing else', async () => {
    for (const { id, key, open: openAgent, signIn, provider } of [...CODING_AGENTS, legacyGemini]) {
      calls = []
      const started = async (call: ProgramCall): Promise<ProgramLine> => { calls.push(call); throw new Error('not here') }
      await expect(openAgent({ folder, key: 'the-key', keyAddress: '', usd: 5, start: started, heard: () => undefined, mayI: answer })).rejects.toThrow('metered provider')
      expect(calls).toHaveLength(0)
      await expect(openAgent({ folder, key: 'a-token', keyAddress: 'http://127.0.0.1:3129', usd: 5, start: started, heard: () => undefined, mayI: answer })).rejects.toThrow('not here')
      if (id === 'antigravity') {
        expect(calls[0]?.args.slice(-3)).toEqual(['agy', 'acp', '--process-per-session'])
        expect(calls[0]?.env).toEqual({ GEMINI_API_KEY: 'a-token', GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:3129' })
        expect(signIn?.args[1]).toContain('login --no-browser')
        expect(signIn?.sites).toContain('accounts.google.com')
      } else if (id === 'freehand') {
        expect(calls[0]?.command).toBe('/bin/sh')
        expect(calls[0]?.args[1]).toContain('--provider anthropic')
        expect(calls[0]?.args[1]).toContain('--api-key-env ANTHROPIC_API_KEY')
        expect(calls[0]?.args[1]).toContain('FREEHAND_HOME="$HOME/.freehand"')
        expect(calls[0]?.env).toEqual({ FREEHAND_NO_UPDATE_CHECK: '1', ANTHROPIC_API_KEY: 'a-token', ANTHROPIC_BASE_URL: 'http://127.0.0.1:3129' })
      } else {
        expect(calls[0]?.command).toBe('npx')
        expect(calls[0]?.args[1]).toMatch(/^@[\w-]+\/[\w-]+@\d+\.\d+\.\d+$/)
      }
      expect(JSON.stringify(calls[0]?.args)).not.toContain('a-token')
      expect(Object.values(calls[0]?.env ?? {}).filter(value => value === 'a-token')).toHaveLength(1)
      expect(key.name).toMatch(/^CODING_/)
      expect(provider?.origin, id).toMatch(/^https:\/\/[\w.]+$/)
      expect(Object.values(calls[0]?.env ?? {}).filter(value => value.includes('http://127.0.0.1:3129')), id).toHaveLength(1)
      if (signIn !== undefined) {
        if (id !== 'antigravity') {
          expect(signIn.args.slice(0, 2)).toEqual(['--echo', 'never'])
          expect(signIn.args[3]).toMatch(id === 'claude' ? / --cli auth login$/ : / login --device-auth$/)
        }
        await expect(openAgent({ folder, key: '', keyAddress: '', usd: 5, start: started, heard: () => undefined, mayI: answer })).rejects.toThrow('not here')
        expect(JSON.stringify(calls[1]?.env)).not.toContain('KEY')
        expect(signIn.sites.length, id).toBeGreaterThan(0)
      }
    }
  })

  it('passes Claude Code an ACP budget only for a paid job with an explicit limit', async () => {
    for (const [key, cap] of [['test-token', undefined], ['test-token', 8.25], ['', 8.25]] as const) {
      told = ''
      const agent = await claudeCode.open({
        folder, key, keyAddress: key ? 'http://127.0.0.1:3129' : '', ...(cap === undefined ? {} : { usd: cap }),
        start: () => start({ command: process.execPath, args: [STANDIN], env: {} }),
        heard: () => undefined, mayI: answer,
      })
      await agent.close()
      expect(told).toContain('"ask":["Bash","WebFetch"]')
      if (key && cap !== undefined) expect(told).toContain(`"maxBudgetUsd":${cap}`)
      else expect(told).not.toContain('maxBudgetUsd')
    }
  })

  it('selects Antigravity default mode and authenticates with a job token outside the ACP messages', async () => {
    const agent = await antigravity.open({
      folder, key: 'test-token', keyAddress: 'http://127.0.0.1:3129', usd: 5,
      start: call => start({ command: process.execPath, args: [STANDIN], env: { KEY: call.env.GEMINI_API_KEY ?? '', STANDIN: JSON.stringify({ needs: 'gemini-api-key', echo: true }) } }),
      heard: event => { heard.push(event) }, mayI: answer,
    })
    expect(await agent.work(DO(), never)).toBe('done')
    expect(said()).toMatch(/^default /)
    expect(told).toContain('"methodId":"gemini-api-key"')
    expect(told).not.toContain('test-token')
    await agent.close()
  })

  it.skipIf(process.platform !== 'linux')('checks the Antigravity download and cache before launching the CLI', () => {
    const program = agy('acp')
    const script = program.args[1] ?? ''
    expect(script).toContain('https://storage.googleapis.com/antigravity-public/antigravity-cli/')
    expect(script.match(/hash=[0-9a-f]{64}/g)).toHaveLength(2)
    // Replace the pin and downloader with an offline fixture. Nothing contacts Google.
    writeFileSync(join(folder, 'antigravity'), '#!/bin/sh\necho "$* auto-update-disabled=$AGY_CLI_DISABLE_AUTO_UPDATE"\n', { mode: 0o700 })
    execFileSync('tar', ['-czf', 'fixture.tgz', 'antigravity'], { cwd: folder })
    const digest = createHash('sha256').update(readFileSync(join(folder, 'fixture.tgz'))).digest('hex')
    // Some sha256sum implementations print failures even with --status.
    const run = () => spawnSync(program.command, ['-c', `sha256sum() { command sha256sum "$@" || { echo 'FAILED open or read'; return 1; }; }
curl() { test -z "$(printenv GEMINI_API_KEY)" && cp "$HOME/fixture.tgz" "$tmp"; }
${script.replaceAll(/hash=[0-9a-f]{64}/g, 'hash=' + digest)}`, ...program.args.slice(2)], {
      cwd: folder, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: folder, GEMINI_API_KEY: 'test-token' },
    })
    expect(run().stdout).toBe('acp --process-per-session auto-update-disabled=true\n')
    writeFileSync(join(folder, 'fixture.tgz'), 'bad download')
    expect(run().status).toBe(0)
    const cache = /cache="\$HOME\/(.+)"/.exec(script)?.[1] ?? ''
    writeFileSync(join(folder, cache, 'cli.tar.gz'), 'bad cache')
    expect(run()).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('SHA-256 verification') })
  })

  it.skipIf(process.platform !== 'linux')('launches FreeHand via installed binary or uvx fallback with isolated home and metered API base', () => {
    const program = freehandAcp()
    const bin = join(folder, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'freehand'), '#!/bin/sh\necho "bin:$* home=$FREEHAND_HOME no_update=$FREEHAND_NO_UPDATE_CHECK"\n', { mode: 0o700 })
    const direct = spawnSync(program.command, program.args, {
      cwd: folder,
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: folder, ANTHROPIC_BASE_URL: 'http://127.0.0.1:4123', ANTHROPIC_API_KEY: 'metered-token' },
    })
    expect(direct.status).toBe(0)
    expect(direct.stdout).toBe(`bin:--provider anthropic --api-base http://127.0.0.1:4123 --api-key-env ANTHROPIC_API_KEY acp home=${folder}/.freehand no_update=1\n`)

    rmSync(join(bin, 'freehand'))
    writeFileSync(join(bin, 'uvx'), '#!/bin/sh\necho "uvx:$* home=$FREEHAND_HOME"\n', { mode: 0o700 })
    const viaUvx = spawnSync(program.command, program.args, {
      cwd: folder,
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: folder, ANTHROPIC_BASE_URL: 'http://127.0.0.1:4123', ANTHROPIC_API_KEY: 'metered-token' },
    })
    expect(viaUvx.status).toBe(0)
    expect(viaUvx.stdout).toBe(`uvx:--from freehand-ai==0.2.1 freehand --provider anthropic --api-base http://127.0.0.1:4123 --api-key-env ANTHROPIC_API_KEY acp home=${folder}/.freehand\n`)
  })
})
