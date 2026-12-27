import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NotSignedInError, type AgentAtWork, type AgentEvent, type AgentStep, type ProgramCall, type ProgramLine } from '../../slots/src/index.ts'
import { CODING_AGENTS, openAcp, type AcpOptions } from '../src/index.ts'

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
  const open = (standin: object = {}, options: Partial<AcpOptions> = {}, key = ''): Promise<AgentAtWork> => openAcp(
    { command: process.execPath, args: [STANDIN], env: { STANDIN: JSON.stringify(standin), ...(key === '' ? {} : { KEY: key }) }, ...options },
    { folder, key, keyAddress: '', usd: 5, start, heard: (event) => { heard.push(event) }, mayI: (step) => { steps.push(step); return answer(step) } },
  )
  const said = (): string => heard.map(event => event.is === 'says' ? event.text : '').join('')
  const never = new AbortController().signal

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
    for (const { id, provider } of CODING_AGENTS) {
      const path = id === 'claude' ? '/v1/messages' : id === 'codex' ? '/v1/responses' : '/v1beta/models/gemini-flash:streamGenerateContent'
      expect(provider?.allows('POST', path), id).toBe(true)
      expect(provider?.allows('GET', path), id).toBe(false)
      expect(provider?.allows('POST', '/v1/files'), id).toBe(false)
      expect(provider?.allows('DELETE', '/v1/models'), id).toBe(false)
    }
  })

  it('starts each real agent as its maker says, with its own key and nothing else', async () => {
    for (const { id, key, open: openAgent, signIn, provider } of CODING_AGENTS) {
      calls = []
      const started = async (call: ProgramCall): Promise<ProgramLine> => { calls.push(call); throw new Error('not here') }
      await expect(openAgent({ folder, key: 'the-key', keyAddress: '', usd: 5, start: started, heard: () => undefined, mayI: answer })).rejects.toThrow('metered provider')
      expect(calls).toHaveLength(0)
      await expect(openAgent({ folder, key: 'a-token', keyAddress: 'http://127.0.0.1:3129', usd: 5, start: started, heard: () => undefined, mayI: answer })).rejects.toThrow('not here')
      expect(calls[0]?.command).toBe('npx')
      expect(calls[0]?.args[1]).toMatch(/^@[\w-]+\/[\w-]+@\d+\.\d+\.\d+$/)
      expect(Object.values(calls[0]?.env ?? {}).filter(value => value === 'a-token')).toHaveLength(1)
      expect(key.name).toMatch(/^CODING_/)
      expect(provider?.origin, id).toMatch(/^https:\/\/[\w.]+$/)
      expect(Object.values(calls[0]?.env ?? {}).filter(value => value.includes('http://127.0.0.1:3129')), id).toHaveLength(1)
      if (signIn !== undefined) {
        await expect(openAgent({ folder, key: '', keyAddress: '', usd: 5, start: started, heard: () => undefined, mayI: answer })).rejects.toThrow('not here')
        expect(JSON.stringify(calls[1]?.env)).not.toContain('KEY')
        expect(signIn.sites.length, id).toBeGreaterThan(0)
      }
    }
  })
})
