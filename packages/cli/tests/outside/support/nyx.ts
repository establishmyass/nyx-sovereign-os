/**
 * Nyx as her owner meets her: the program is started, and everything goes through her web address. These tests know
 * nothing about how she is built inside, so the same ones judge an older version, this one and the next.
 *
 * `NYX_OUTSIDE_BIN` names the program of another version, for example of a checkout of `main` beside this one:
 *
 *   NYX_OUTSIDE_BIN=/path/to/other/packages/cli/dist/bin.js pnpm exec vitest run packages/cli/tests/outside
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { NyxAuthService, totpCode, totpStep } from '../../../../auth/src/index.ts'
import { CredentialsVault, NyxKernel } from '../../../../kernel/src/index.ts'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply, type StandinRequest } from '../../../../llm/tests/support/deepseek-standin.ts'

export const BIN = process.env.NYX_OUTSIDE_BIN ?? resolve(import.meta.dirname, '../../../dist/bin.js')

export type Reply = StandinReply | undefined
export type Json = Record<string, any>
export interface Message { readonly id: number, readonly role: string, readonly content: string, readonly toolName?: string, readonly toolCallId?: string, readonly toolCalls: readonly { readonly name: string, readonly arguments: Json }[] }
export interface Event { readonly id: number, readonly type: string, readonly data: Json }

export const wait = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms))

export async function until<T>(what: string, look: () => Promise<T | undefined | false> | T | undefined | false, ms: number = 8000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const found = await look()
    if (found !== undefined && found !== false) return found
    if (Date.now() > end) throw new Error(`Waited too long: ${what}`)
    await wait(15)
  }
}

/** The words of a message to the AI model, whatever form they have. */
export const wordsOf = (message: { readonly content?: unknown } | undefined): string => typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '')
export const lastWords = (request: StandinRequest): string => wordsOf(request.messages.at(-1))
export const allWords = (request: StandinRequest): string => request.messages.map(wordsOf).join('\n')
export const command = (text: string): StandinReply => ({ reasoning: 'Run it.', toolCalls: [{ name: 'bash_exec', arguments: { command: text } }] })
export const use = (name: string, args: Json): StandinReply => ({ reasoning: 'Use it.', toolCalls: [{ name, arguments: args }] })

export class Outside {
  readonly folder = mkdtempSync(join(tmpdir(), 'nyx-outside-'))
  readonly work = join(this.folder, 'work')
  home = join(this.folder, 'home')
  /** What the AI model answers. Without an answer of the test, it says "Good." */
  answer: (request: StandinRequest, index: number) => Reply | Promise<Reply> = () => undefined
  /** What she printed, for a test that failed. */
  said = ''
  env: Record<string, string> = {}
  bin = BIN
  private standin: DeepSeekStandin | undefined
  private child: ChildProcess | undefined
  private yes: NodeJS.Timeout | undefined
  private address = ''
  /** The key of the owner's device. */
  private key = ''

  get requests(): readonly StandinRequest[] { return this.ai.requests }
  get ai(): DeepSeekStandin {
    if (this.standin === undefined) throw new Error('The stand-in is not running.')
    return this.standin
  }

  private environment(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH, HOME: this.folder, LANG: 'C.UTF-8', TZ: 'UTC',
      NYX_HOME: this.home, NYX_WORKSPACE: this.work, NYX_PORT: '0',
      // These tests look at the questions that she asks where nothing keeps her programs apart. walls.spec.ts builds them.
      NYX_WALLS: 'off',
      DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: this.standin?.baseUrl ?? '',
      ...this.env,
    }
  }

  /** An owner with one device, written into her home folder the way `nyx setup` does it. A backup that came back has the owner, but no device. */
  private async signIn(): Promise<void> {
    const kernel = new NyxKernel()
    kernel.provide('vault', new CredentialsVault({ homeDir: this.home, env: {} }))
    const auth = await kernel.mount(new NyxAuthService({ dbPath: join(this.home, 'state', 'auth.sqlite'), scryptCost: 1024 }))
    try {
      if (!auth.isSetUp) {
        const { draftId, secret } = auth.beginLocalSetup()
        await auth.completeLocalSetup({ draftId, password: 'quiet moon over water', code: totpCode(secret, totpStep()) })
      }
      if (auth.listDevices().length === 0) this.key = auth.addDevice({ name: 'The test' }).key
    } finally {
      await kernel.shutdown()
    }
  }

  async start(): Promise<void> {
    mkdirSync(this.work, { recursive: true })
    await this.signIn()
    this.standin ??= await startDeepSeekStandin({ replies: async (request, index) => await this.answer(request, index) ?? { content: 'Good.' } })
    const child = spawn(process.execPath, [this.bin, 'up'], { cwd: this.folder, env: this.environment(), stdio: ['ignore', 'pipe', 'pipe'] })
    this.child = child
    let printed = ''
    const note = (part: Buffer): void => { printed += part.toString(); this.said += part.toString() }
    child.stdout.on('data', note)
    child.stderr.on('data', note)
    this.address = await until('she starts', () => {
      if (child.exitCode !== null) throw new Error(`She ended while starting:\n${printed}`)
      return /Healthcheck: (http:\/\/\S+)\/api\/health/.exec(printed)?.[1]
    }, 20_000)
  }

  /** Stop her the way an update does, or without a warning, like a power cut. */
  async stop(signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): Promise<void> {
    const { child } = this
    this.child = undefined
    if (child === undefined || child.exitCode !== null) return
    const gone = new Promise(done => child.once('exit', done))
    child.kill(signal)
    await gone
  }

  async end(): Promise<void> {
    clearInterval(this.yes)
    await this.stop('SIGKILL')
    await this.standin?.close()
    rmSync(this.folder, { recursive: true, force: true })
  }

  /** Run one of her commands to its end, such as `nyx backup`. */
  run(...args: string[]): { readonly code: number | null, readonly out: string } {
    const { status, stdout, stderr } = spawnSync(process.execPath, [this.bin, ...args], { cwd: this.folder, env: this.environment(), encoding: 'utf8' })
    return { code: status, out: `${stdout}${stderr}` }
  }

  /** Take one setting out of her file, as if it had never been there. */
  forget(setting: string): void {
    const path = join(this.home, 'settings.json')
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')) as Json, [setting]: undefined }, null, 2))
  }

  call(path: string, options: RequestInit & { readonly token?: string } = {}): Promise<Response> {
    const { token = this.key, ...init } = options
    return fetch(`${this.address}${path}`, { ...init, headers: { ...(token === '' ? {} : { authorization: `Bearer ${token}` }), ...init.headers } })
  }
  async get(path: string): Promise<Json> { return (await this.call(path)).json() as Promise<Json> }
  async post(path: string, body: Json = {}): Promise<Json> { return (await this.call(path, { method: 'POST', body: JSON.stringify(body) })).json() as Promise<Json> }

  async send(text: string, more: Json = {}): Promise<{ readonly runId: string, readonly sessionId: string }> {
    const answer = await this.post('/api/messages', { text, sessionId: 'talk', ...more })
    if (typeof answer.runId !== 'string') throw new Error(`The message was refused: ${JSON.stringify(answer)}`)
    return answer as { runId: string, sessionId: string }
  }
  async runOf(runId: string): Promise<Json> {
    const { runs } = await this.get('/api/runs')
    return (runs as Json[]).find(run => run.id === runId) ?? {}
  }
  /** Wait until a run is over, and say how it ended. */
  async over(runId: string, ms: number = 8000): Promise<Json> {
    return until(`the run ends\n${this.said}`, async () => {
      const run = await this.runOf(runId)
      return !['queued', 'running', 'waiting', undefined].includes(run.status as string) && run
    }, ms)
  }
  async waitsFor(runId: string): Promise<Json> {
    await until('she asks', async () => (await this.runOf(runId)).status === 'waiting')
    return (await this.get('/api/approvals')).pending[0] as Json
  }
  /** The owner lets her run every command. Where nothing keeps her programs apart, "Always" doesn't count, and they say yes each time. */
  async allowCommands(): Promise<void> {
    await this.post('/api/nyx/policy', { id: 'commands', choice: 'allow' })
    clearInterval(this.yes)
    this.yes = setInterval(() => {
      void this.get('/api/approvals').then(({ pending }) => Promise.all((pending as Json[]).filter(({ toolName }) => toolName === 'bash_exec').map(({ code }) => this.decide(code as string, 'approve')))).catch(() => undefined)
    }, 25)
  }
  async askAboutCommands(choice: 'ask' | 'deny' = 'ask'): Promise<void> {
    clearInterval(this.yes)
    await this.post('/api/nyx/policy', { id: 'commands', choice })
  }
  decide(code: string, decision: 'approve' | 'deny' | 'trust'): Promise<Json> { return this.post('/api/approvals/decide', { code, decision }) }
  async messages(sessionId: string = 'talk'): Promise<Message[]> { return (await this.get(`/api/conversation?sessionId=${encodeURIComponent(sessionId)}`)).messages as Message[] }
  /** The words of her last answer in a chat. */
  async lastAnswer(sessionId: string = 'talk'): Promise<string> { return (await this.messages(sessionId)).findLast(message => message.role === 'assistant')?.content ?? '' }
  /** Send a message, wait for the end, and give back what she answered. */
  async talk(text: string, more: Json = {}): Promise<string> {
    const { runId, sessionId } = await this.send(text, more)
    const run = await this.over(runId)
    if (run.status !== 'done') throw new Error(`The run ended as ${String(run.status)}: ${String(run.error)}`)
    return this.lastAnswer(sessionId)
  }
  /** Everything that a screen hears about a run, from a point on until its end. */
  async listen(runId: string, after: number = 0): Promise<Event[]> { return readEvents(await (await this.call(`/api/runs/stream?id=${runId}&after=${after}`)).text()) }

  file(name: string): string | undefined { const path = join(this.work, name); return existsSync(path) ? readFileSync(path, 'utf8') : undefined }
  linesIn(name: string): number { return (this.file(name) ?? '').split('\n').filter(Boolean).length }
}

export const readEvents = (stream: string): Event[] => stream.split('\n\n').flatMap((block) => {
  const type = /^event: (.*)$/m.exec(block)?.[1]
  return type === undefined ? [] : [{ id: Number(/^id: (.*)$/m.exec(block)?.[1] ?? 0), type, data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? '{}') as Json }]
})
