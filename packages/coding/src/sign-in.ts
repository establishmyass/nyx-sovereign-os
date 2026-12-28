/**
 * Runs an agent's own sign-in in the place where the agent works later, and shows the owner what it says. Nyx never sees
 * the plan's password. What the owner types here goes to that program and is kept nowhere.
 * @module @nyx-os/coding/sign-in
 */

import { stripVTControlCharacters } from 'node:util'
import type { SettingsStore } from '@nyx-os/kernel'
import type { CodingAgent, ProgramLine } from '@nyx-os/slots'
import type { Workspace } from '@nyx-os/workspace'
import { startAs } from './desk.ts'
import type { SignInView } from './types.ts'

const MOST = 4000
const TOO_LONG_MS = 900_000

const isOn = (sites: readonly string[], link: string): boolean => {
  if (!URL.canParse(link)) return false
  const { protocol, hostname, username, password } = new URL(link)
  return protocol === 'https:' && !username && !password && sites.some(site => hostname === site || hostname.endsWith(`.${site}`))
}

export class SignIns {
  private readonly workspace: Workspace
  private readonly done: (agent: CodingAgent) => void
  private now: { readonly agent: CodingAgent, readonly program: ProgramLine, words: string, state: SignInView['state'] } | undefined

  /** Goes up with each beginning and each end, so that a program that comes too late is noticed. */
  private turn = 0

  constructor(workspace: Workspace, done: (agent: CodingAgent) => void) { this.workspace = workspace; this.done = done }

  get view(): SignInView | undefined {
    if (this.now === undefined) return undefined
    const { agent, state, words } = this.now
    const links = [...new Set(words.match(/https:\/\/[^\s"'<>]+/g) ?? [])].filter(link => isOn(agent.signIn?.sites ?? [], link))
    return { agent: agent.id, state, words, links }
  }

  isRunning(agentId: string): boolean { return this.now?.state === 'running' && this.now.agent.id === agentId }

  async begin(agent: CodingAgent, settings?: SettingsStore): Promise<void> {
    const { signIn } = agent
    if (signIn === undefined) throw new Error(`${agent.name} works with a key only.`)
    this.stop()
    const { turn } = this
    const { command, args, env } = signIn
    const program = await startAs(this.workspace, agent, settings)({ command, args, env })
    if (turn !== this.turn) { program.kill(); throw new Error('This sign-in was stopped before it began.') }
    const mine = { agent, program, words: '', state: 'running' as SignInView['state'] }
    this.now = mine
    const hear = (chunk: Buffer): void => {
      const said = stripVTControlCharacters(chunk.toString('utf8')).replaceAll('\r\n', '\n').replaceAll('\r', '\n').replace(/[^\n\t\P{Cc}]/gu, '')
      mine.words = (mine.words + said).replace(/\n{3,}/g, '\n\n').slice(-MOST)
    }
    program.stdin.on('error', () => undefined)
    program.stdout.on('data', hear)
    program.stderr.on('data', hear)
    const timer = setTimeout(() => { program.kill() }, TOO_LONG_MS)
    timer.unref()
    void program.ended.then(({ code, problem }) => {
      clearTimeout(timer)
      if (turn !== this.turn) return
      mine.state = code === 0 ? 'done' : 'failed'
      if (code === 0) this.done(agent)
      else if (problem !== undefined) hear(Buffer.from(`\n${problem}`))
    })
  }

  /** What the owner types, such as a code that the site showed them. */
  say(words: string): void {
    if (this.now?.state !== 'running') throw new Error('This sign-in is over. Begin again.')
    this.now.program.stdin.write(`${words.replace(/[\r\n]+/g, '')}\r`)
  }

  stop(): void {
    this.turn += 1
    this.now?.program.kill()
    this.now = undefined
  }
}
