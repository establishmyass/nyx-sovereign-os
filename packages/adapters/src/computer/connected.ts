/**
 * The owner's own computers, as far as they are connected now. Each one runs the Nyx app and opens a line to the server,
 * so nothing on it listens. What she may do there is decided before, by the guard, and once more on the computer itself.
 * @module @nyx-os/adapters/computer/connected
 */

import { randomUUID } from 'node:crypto'
import { answered, type SocketEars, type SocketLine } from '@nyx-os/kernel'
import type { ComputerDriver, ComputerNews, ComputerSession, ComputerTarget } from '@nyx-os/slots'
import { LIMITS, NEWER_LINE, REMOVED, readApps, readMessage, readResult, readScreen, type Fields, type FromComputer, type Question } from './messages.ts'

const HOW_TO_CONNECT = 'No computer is connected now. The owner connects one in the app under Settings, Computers. One that is connected already has to be switched on, with the Nyx app running.'

interface Answer { readonly ok: Fields, readonly picture: Buffer | undefined }
interface Waiting { readonly done: (answer: Answer) => void, readonly fail: (error: Error) => void }

class ConnectedComputer {
  readonly target: ComputerTarget
  /** What it needs before she can use it. Until it says so itself, nobody knows. */
  missing: string | undefined = 'It is connecting.'
  private readonly line: SocketLine
  private readonly gone: () => void
  private readonly waiting = new Map<number, Waiting>()
  private readonly sessions = new Map<string, (news: ComputerNews) => void>()
  private count = 0
  private lastHeard = Date.now()
  private readonly pulse: NodeJS.Timeout
  private isGone = false

  constructor(line: SocketLine, target: ComputerTarget, gone: () => void, beatMs: number, silenceMs: number) {
    this.line = line
    this.target = target
    this.gone = gone
    this.pulse = setInterval(() => {
      // A computer that went to sleep closes nothing.
      if (Date.now() - this.lastHeard > silenceMs) this.end(1001, 'Nobody answers.')
      else this.line.send(JSON.stringify({ beat: true }))
    }, beatMs)
    this.pulse.unref()
  }

  ask(question: Question, signal: AbortSignal = AbortSignal.timeout(LIMITS.answerMs)): Promise<Answer> {
    if (this.isGone) return Promise.reject(this.lost())
    const id = this.count += 1
    const work = new Promise<Answer>((done, fail) => { this.waiting.set(id, { done, fail }) })
    const stop = (): void => { if (this.waiting.delete(id)) this.line.send(JSON.stringify({ cancel: id })) }
    signal.addEventListener('abort', stop, { once: true })
    this.line.send(JSON.stringify({ id, ...question }))
    return answered(work, signal).finally(() => { signal.removeEventListener('abort', stop); this.waiting.delete(id) })
  }

  async open(apps: readonly string[], until: number): Promise<ComputerSession> {
    const session = randomUUID()
    const early: ComputerNews[] = []
    let heard = (news: ComputerNews): void => { early.push(news) }
    this.sessions.set(session, (news) => { if (news === 'ended' || news === 'stopped') this.sessions.delete(session); heard(news) })
    // Its clock may be wrong, so it hears how long, and not until when.
    try { await this.ask({ do: 'open', session, apps, forMs: Math.max(1000, Math.min(LIMITS.sessionMs, until - Date.now())) }) } catch (error) {
      this.sessions.delete(session)
      // It may have opened a moment too late.
      if (!this.isGone) void this.ask({ do: 'close', session }).catch(() => undefined)
      throw error
    }
    return {
      look: async ({ withPicture, whole }, signal) => { const { ok, picture } = await this.ask({ do: 'look', session, ...(withPicture ? { picture: true } : {}), ...(whole === true ? { whole } : {}) }, signal); return readScreen(ok, picture) },
      act: async (act, state, signal) => readResult((await this.ask({ do: 'act', session, state, act }, signal)).ok),
      give: async (to) => { await this.ask({ do: 'give', session, to }) },
      listen: (then) => { heard = then; for (const news of early.splice(0)) then(news) },
      close: async () => { this.sessions.delete(session); if (!this.isGone) await this.ask({ do: 'close', session }) },
    }
  }

  hear(message: string | Buffer): void {
    let said: FromComputer
    try { said = readMessage(message) } catch (error) { this.end(1007, error instanceof Error ? error.message : ''); return }
    this.lastHeard = Date.now()
    switch (said.kind) {
      case 'answer': this.waiting.get(said.id)?.done(said); return
      case 'error': this.waiting.get(said.id)?.fail(new Error(said.why)); return
      case 'ready': this.missing = said.missing === '' ? undefined : said.missing; return
      case 'hands': this.sessions.get(said.session)?.(said.to); return
      case 'over': this.sessions.get(said.session)?.(said.why)
    }
  }

  private lost(): Error { return new Error(`${this.target.name} is not connected any more.`) }
  end(code: number, why: string): void { this.line.close(code, why); this.over() }
  over(): void {
    if (this.isGone) return
    this.isGone = true
    clearInterval(this.pulse)
    for (const { fail } of this.waiting.values()) fail(this.lost())
    for (const tell of this.sessions.values()) tell('ended')
    this.gone()
  }
}

export class ConnectedComputers implements ComputerDriver {
  readonly id = 'own-computers'
  readonly name = 'The computers that you connected'
  private readonly all = new Map<string, ConnectedComputer>()
  private readonly changed: (id: string) => void
  private readonly beatMs: number
  private readonly silenceMs: number

  /** @param changed hears of each computer that comes or goes */
  constructor(changed: (id: string) => void = () => undefined, beatMs: number = LIMITS.beatMs, silenceMs: number = LIMITS.silenceMs) {
    this.changed = changed
    this.beatMs = beatMs
    this.silenceMs = silenceMs
  }

  /** A computer opened its line and is signed in. An older line of the same one closes. */
  take(line: SocketLine, target: ComputerTarget): SocketEars {
    this.all.get(target.id)?.end(NEWER_LINE, 'Connected again.')
    const computer = new ConnectedComputer(line, target, () => { if (this.all.get(target.id) === computer) { this.all.delete(target.id); this.changed(target.id) } }, this.beatMs, this.silenceMs)
    this.all.set(target.id, computer)
    return {
      heard: (message) => { const before = computer.missing; computer.hear(message); if (computer.missing !== before) this.changed(target.id) },
      closed: () => { computer.over() },
    }
  }

  /** A project is a separate local grant. No application-control session or arbitrary shell access. */
  async developer(id: string, request: Fields): Promise<Fields> {
    const peer = this.all.get(id)
    if (!peer) throw new Error('Computer offline')
    const { ok } = await peer.ask({ do: 'developer', request }, AbortSignal.timeout(8000))
    if (peer !== this.all.get(id)) throw new Error('Computer changed')
    return ok
  }

  /** The owner removed it, and its key is gone. */
  drop(id: string): void { this.all.get(id)?.end(REMOVED, 'Removed.') }

  missing(): string | undefined {
    const all = [...this.all.values()]
    if (all.length === 0) return HOW_TO_CONNECT
    return all.every(({ missing }) => missing !== undefined) ? all.map(({ target, missing }) => `${target.name}: ${missing}`).join(' ') : undefined
  }

  targets(): Promise<readonly ComputerTarget[]> {
    return Promise.resolve([...this.all.values()].map(({ target, missing }) => ({ ...target, ...(missing === undefined ? {} : { missing }) })))
  }

  private one(id: string): ConnectedComputer {
    const computer = this.all.get(id)
    if (computer === undefined) throw new Error('This computer is not connected now.')
    if (computer.missing !== undefined) throw new Error(`${computer.target.name}: ${computer.missing}`)
    return computer
  }
  async apps(target: string): Promise<readonly string[]> { return readApps((await this.one(target).ask({ do: 'apps' })).ok) }
  async open({ target, apps, until }: { readonly target: string, readonly apps: readonly string[], readonly until: number }): Promise<ComputerSession> { return this.one(target).open(apps, until) }
}
