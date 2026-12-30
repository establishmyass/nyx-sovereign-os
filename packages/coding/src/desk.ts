/**
 * Hands a task to a coding agent and brings its work back. The agent runs as a user of its own in the workspace's
 * container, in a folder of its own, with a key or a sign-in that is for it alone. Nothing of hers is in there.
 * @module @nyx-os/coding/desk
 */

import { createHmac, randomBytes } from 'node:crypto'
import { scopeOf, scopedEgressPort, type SettingsStore, type ToolOutcome } from '@nyx-os/kernel'
import { NotSignedInError, type AgentStep, type CodingAgent, type ProgramCall, type ProgramLine } from '@nyx-os/slots'
import type { Workspace } from '@nyx-os/workspace'
import type { Pass, Reserve } from './key-door.ts'
import { folderThere, landWork, needParcel, packProject, packUpThere, unpackThere } from './parcel.ts'
import type { CodingStore } from './store.ts'
import type { CodingJob } from './types.ts'

const MOST_WORDS = 6000
const TICK_MS = 1000
/** A question to the owner can take a day. After that, a job is over in any case. */
const LONGEST_MS = 26 * 3_600_000
/** More than this nobody can judge, and no command of an honest agent is that long. */
const MOST_IN_A_STEP = 8000
/** The log keeps a line for each step that she looks at. */
const MOST_STEPS = { inAMinute: 60, atOnce: 8 } as const
const MOST_NOTES = 20
const ON_AGAIN = 'Nyx was started again in the middle of it. With op: go_on it goes on from what stands in its copy.'

export interface JobLimits {
  readonly minutes: number
  /** Optional ceiling across all rounds of this paid job. */
  readonly usd: number | undefined
}

export interface DeskDoors {
  readonly store: CodingStore
  readonly workspace: Workspace
  readonly settings: SettingsStore | undefined
  readonly redact: (value: string) => string
  /** What the owner gave for this agent, or nothing when they signed in with its own program. */
  readonly keyOf: (agent: CodingAgent) => string
  /** Put a token in the place of the key for one job. Undefined only for a sign-in without a key. */
  readonly lend: (agent: CodingAgent, key: string, reserve: Reserve) => Pass | undefined
  /** Recheck the parent task before each paid request, even if its status changed during the job. */
  readonly sharedLimit: (sessionId: string) => string | undefined
  /** The agent didn't know them, so whatever was noted about a sign-in is over. */
  readonly signedOut: (agent: CodingAgent) => void
  /** Hold one step of an agent against the owner's rules, and ask them where those say so. */
  readonly ask: (job: CodingJob, agent: CodingAgent, step: AgentStep, callId: string, signal: AbortSignal) => Promise<ToolOutcome>
  /** Count what the owner pays for. False when no more may be spent today. */
  readonly spend: (job: CodingJob, agent: CodingAgent, usd: number) => boolean
  readonly ended: (job: CodingJob, wasAwaited: boolean) => void
}

interface Running {
  readonly job: CodingJob
  readonly stop: AbortController
  readonly over: Promise<CodingJob>
  /** Captured when this job acquired its key. Vault settings can change while it runs. */
  stopPaid?: () => void
  /** Whoever waits for its end now. */
  waiting: number
  /** What it says and does now. */
  now: string
}

/** The name under which its program runs. No plugin can have one that begins like this, so none gets at its sign-in. */
export const programName = ({ id }: CodingAgent, job?: string): string => job === undefined ? `_agent_${id}` : `_${job}`
export const startAs = (workspace: Workspace, agent: CodingAgent, settings?: SettingsStore, job?: string) => async (program: ProgramCall): Promise<ProgramLine> => {
  // Only the router knows the upstream address and credentials. Keep local key-door traffic inside.
  const port = await scopedEgressPort('workspace', agent.id, settings)
  const address = `http://door-workspace:${port}`
  const local = 'localhost,127.0.0.1,::1'
  const env = port === 0 ? program.env : {
    ...program.env, NYX_EGRESS: address, NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: address, HTTPS_PROXY: address, NO_PROXY: local, http_proxy: address, https_proxy: address, no_proxy: local,
  }
  // The container can have come back with its network open since the job began.
  if (!workspace.isSeparate()) throw new Error('The workspace isn\'t apart from the rest of the server right now, so no other program starts there.')
  return workspace.startProgram({ ...program, env, name: programName(agent, job) })
}

const FRAME = 'You work in a copy of the project, in the folder where you start. When you stop, what stands in that folder is taken over for a review, so commit nothing, push nothing and publish nothing. Nobody answers questions while you work: where something is open, take the simplest way that fits and say so. At the end say in a few sentences what you changed, how you checked it, and what is left.'

export class CodingDesk {
  private readonly doors: DeskDoors
  // One recent job per harness. Opening a different job or changing the
  // credential, route, caller or project discards the previous identity.
  private readonly salt = randomBytes(32)
  private readonly recent = new Map<string, { scope: string, handle: object }>()
  forgetSession(agentId: string): void { this.recent.delete(agentId) }

  private readonly running = new Map<string, Running>()
  /** She shuts down. What the agents made stays in their copies, because there is no time to fetch it. */
  private isClosing = false

  constructor(doors: DeskDoors) { this.doors = doors }

  workOf(agentId: string): CodingJob | undefined { return [...this.running.values()].find(({ job }) => job.agent === agentId)?.job }
  nowOf(id: string): string { return this.running.get(id)?.now ?? '' }

  /** Begin, and don't wait for the end. */
  begin(agent: CodingAgent, wanted: { readonly project: string, readonly task: string, readonly sessionId: string }, limits: JobLimits): CodingJob {
    this.needFree(agent)
    const job = this.doors.store.add({ agent: agent.id, ...wanted }, Date.now(), this.doors.keyOf(agent) !== '')
    this.set(agent, job, wanted.task, limits, true)
    return job
  }

  /** Give an agent more to do on what it made before. */
  goOn(agent: CodingAgent, job: CodingJob, task: string, sessionId: string, limits: JobLimits): CodingJob {
    this.needFree(agent)
    if (this.doors.store.isolated(job.id) !== (this.doors.keyOf(agent) !== '')) throw new Error('The sign-in method changed. Start a new job to keep the copies separate.')
    if (this.doors.store.held(job.id) > 0) throw new Error('An earlier request has no verified receipt. Its reservation is still held. Start a new job.')
    if (job.given === '') throw new Error('This job never got as far as the project. Start a new one.')
    const again = this.doors.store.change(job.id, { state: 'working', sessionId, report: '', note: '', endedAt: 0 })
    this.set(agent, again, task, limits, false, job.report || 'nothing')
    return again
  }

  /**
   * When the owner stops the chat that waits, the job stops too, but only one of this very chat.
   * @returns the job as it stands when it ends, or after this time
   */
  async wait(id: string, ms: number, sessionId: string, signal?: AbortSignal): Promise<CodingJob> {
    const running = this.running.get(id)
    if (running === undefined) return this.doors.store.need(id)
    running.waiting += 1
    let timer: NodeJS.Timeout | undefined
    let leave = (): void => undefined
    const stop = (): void => { if (running.job.sessionId === sessionId) running.stop.abort(); else leave() }
    try {
      return await Promise.race([running.over, new Promise<CodingJob>((done) => {
        leave = () => { done(running.job) }
        timer = setTimeout(leave, ms)
        signal?.addEventListener('abort', stop, { once: true })
        if (signal?.aborted === true) stop()
      })])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      running.waiting -= 1
    }
  }

  async stop(id: string): Promise<CodingJob> {
    const running = this.running.get(id)
    running?.stop.abort()
    return running === undefined ? this.doors.store.need(id) : running.over
  }

  /** For the end of the program. It ends theirs at once, and fetches nothing. */
  async close(): Promise<void> { this.isClosing = true; await this.stopAll(); this.recent.clear() }
  stopPaid(): void { for (const job of this.running.values()) job.stopPaid?.() }
  async stopAll(): Promise<void> { await Promise.all([...this.running.keys()].map(async id => this.stop(id))) }

  private needFree(agent: CodingAgent): void {
    const now = this.workOf(agent.id)
    if (now !== undefined) throw new Error(`${agent.name} still works on ${now.id} (${now.project}). It does one thing at a time.`)
  }

  private set(agent: CodingAgent, job: CodingJob, task: string, limits: JobLimits, isNew: boolean, previous = ''): void {
    const stop = new AbortController()
    const running: Running = { job, stop, waiting: 0, now: 'It starts.', over: Promise.resolve(job) }
    const over = this.work(agent, job, task, limits, isNew, running, previous).then((change) => {
      if (change.state !== 'done') this.forgetSession(agent.id)
      const ended = this.doors.store.change(job.id, { ...change, endedAt: Date.now() })
      const wasAwaited = running.waiting > 0
      this.running.delete(job.id)
      this.doors.ended(ended, wasAwaited)
      return ended
    })
    this.running.set(job.id, Object.assign(running, { over }))
  }

  private async work(agent: CodingAgent, job: CodingJob, task: string, limits: JobLimits, isNew: boolean, running: Running, previous: string): Promise<Pick<CodingJob, 'state' | 'report' | 'branch' | 'commit' | 'changed' | 'note'>> {
    const { store, workspace, keyOf, lend, ask, spend, signedOut } = this.doors
    const { signal } = running.stop
    const key = keyOf(agent)
    // A paid CLI has no shared sign-in. Give the whole job its own workspace identity, including parcel transfer.
    const launch = startAs(workspace, agent, this.doors.settings, store.isolated(job.id) ? job.id : undefined)
    const programs = new Set<ProgramLine>()
    const start = async (program: ProgramCall): Promise<ProgramLine> => {
      const line = await launch(program)
      programs.add(line)
      void line.ended.then(() => { programs.delete(line) })
      if (signal.aborted && !isAtWork) line.kill()
      return line
    }
    const notes: string[] = []
    const note = (words: string): void => { if (notes.length < MOST_NOTES) notes.push(words) }
    // One round after the other has questions of its own, so no answer from before counts for a new one.
    const round = randomBytes(6).toString('hex')
    const over = new AbortController()
    const began = Date.now()
    const asked: number[] = []
    let [report, steps, asking, workedMs] = ['', 0, 0, 0]
    let isBusy = false
    let given = job.given
    let isStep = false
    let why = ''
    const halt = (reason: string): void => { why ||= reason; running.stop.abort() }
    // The time in which it only waits for the owner's answer doesn't count.
    const clock = setInterval(() => {
      if (asking === 0 || isBusy) workedMs += TICK_MS
      isBusy = false
      if (workedMs >= limits.minutes * 60_000 || Date.now() - began > LONGEST_MS) halt(`It had ${limits.minutes} minutes, and they are over.`)
    }, TICK_MS)
    clock.unref()
    // Until it is at work, nothing in it listens to a stop.
    const onStop = (): void => { if (!isAtWork || this.isClosing) for (const program of programs) program.kill() }
    signal.addEventListener('abort', onStop, { once: true })
    let state: CodingJob['state'] = 'failed'
    let isAtWork = false
    let pass: Pass | undefined
    // A CLI may echo its environment in separate ACP chunks or in an error.
    // Keep the token out of approval records, live progress and saved job results.
    let token = ''
    const scrub = (text: string): string => {
      const withoutToken = token ? text.replaceAll(token, '[REDACTED]') : text
      return this.doors.redact(key ? withoutToken.replaceAll(key, '[REDACTED]') : withoutToken)
    }
    if (key !== '') running.stopPaid = () => {
      halt('A daily spending limit was set. This agent cannot reserve from the shared daily budget.')
      pass?.close()
      pass = undefined
      for (const program of programs) program.kill()
    }
    try {
      let folder: string | undefined
      if (isNew) {
        for (const id of store.homes()) {
          signal.throwIfAborted()
          try {
            await workspace.forgetProgram(programName(agent, id))
            store.cleared(id)
          } catch { break }
        }
        const packed = await packProject(workspace, job.project, job.id, signal)
        ;({ given } = packed)
        folder = await unpackThere(start, job.id, packed, signal)
        store.change(job.id, { given })
      } else {
        await needParcel(workspace, job.project, job.id, signal)
        folder = await folderThere(start, job.id, signal)
        if (folder === undefined) throw new Error('Its copy of the project is gone, because it is too old or was removed. Start a new job.')
      }
      signal.throwIfAborted()
      const limit = limits.usd === undefined ? undefined : Math.floor(limits.usd * 1_000_000)
      pass = lend(agent, key, maximum => {
        if (signal.aborted) return undefined
        const failure = this.doors.sharedLimit(job.sessionId)
        if (failure) { halt(failure); return undefined }
        const settle = store.reserve(job.id, maximum, limit)
        if (!settle) return undefined
        return actual => {
          settle(actual)
          if (!spend(job, agent, actual / 1_000_000)) halt('What may be spent on one day is used up.')
        }
      })
      if (key !== '' && pass === undefined) throw new Error('A paid key requires a metered provider.')
      token = pass?.token ?? ''
      const route = this.doors.settings?.get(`scopedEgress.${scopeOf('workspace', agent.id)}`)
      const scope = createHmac('sha256', this.salt).update(JSON.stringify([job.id, job.sessionId, job.project, folder, route, key])).digest('hex')
      const prior = this.recent.get(agent.id)
      const continuity = !isNew && job.sessionId && prior?.scope === scope ? prior.handle : {}
      this.recent.set(agent.id, { scope, handle: continuity })
      const session = await agent.open({
        continuity, folder, key: token, keyAddress: pass?.address ?? '', start, ...(limits.usd === undefined ? {} : { usd: limits.usd }),
        heard: (event) => {
          isBusy = true
          if (event.is === 'says') {
            report = ((isStep ? '' : report) + event.text).slice(-MOST_WORDS)
            isStep = false
            running.now = scrub(report).replace(/nyx_[\w-]{0,39}$/, part => token.startsWith(part) ? '[REDACTED]' : part).slice(-300)
          } else if (event.is === 'step') { isStep = true; steps += 1; running.now = scrub(event.title) }
        },
        mayI: async (step) => {
          if (step.what === 'inside') return true
          if (scrub(step.title) !== step.title || scrub(step.command) !== step.command) {
            note('A step containing a credential was blocked.')
            return false
          }
          const now = Date.now()
          while (asked[0] !== undefined && asked[0] < now - 60_000) asked.shift()
          const isLong = step.command.length > MOST_IN_A_STEP || step.title.length > MOST_IN_A_STEP
          if (isLong || asked.length >= MOST_STEPS.inAMinute || asking >= MOST_STEPS.atOnce) {
            note(`Not allowed: ${step.title.slice(0, 200)} (${isLong ? 'It is too long for anybody to judge.' : 'It asked for too much at once.'})`)
            return false
          }
          asked.push(now)
          asking += 1
          try {
            const { ok, output } = await ask(job, agent, step, `${job.id}:${round}:${++steps}`, AbortSignal.any([signal, over.signal]))
            if (!ok && !signal.aborted) note(`Not allowed: ${step.title.slice(0, 200)} (${output.slice(0, 200)})`)
            return ok
          } finally { asking -= 1 }
        },
      })
      isAtWork = true
      if (signal.aborted) onStop()
      try {
        const reminder = isNew || session.resumed ? '' : `You worked on this copy before. The task was: ${job.task}\n\nWhat you said at the end: ${previous}\n\nNow: `
        const end = await session.work(`${FRAME}\n\n${reminder}${task}`, signal)
        state = end === 'done' ? 'done' : end === 'stopped' ? 'stopped' : 'failed'
        if (end === 'stopped') notes.unshift(why || 'It was stopped.')
        if (end === 'refused') notes.unshift('It refused to do this.')
        if (end === 'ran-out') notes.unshift('It ran out of room before it was done. With op: go_on it can go on.')
      } finally {
        await session.close()
      }
    } catch (error) {
      state = signal.aborted ? 'stopped' : 'failed'
      if (error instanceof NotSignedInError) signedOut(agent)
      notes.unshift(signal.aborted ? why || 'It was stopped.' : error instanceof NotSignedInError
        ? `${agent.name} doesn't know the owner (any more). They sign in again in the app under Settings, Coding agents.`
        : `${agent.name} ${isAtWork ? 'broke off' : 'could not start'}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      delete running.stopPaid
      if (pass?.problem) note(pass.problem)
      pass?.close()
      clearInterval(clock)
      signal.removeEventListener('abort', onStop)
      over.abort()
    }
    const held = store.held(job.id)
    if (held > 0) {
      if (state === 'done') state = 'failed'
      notes.unshift(`Missing verified provider receipt. $${(held / 1_000_000).toFixed(6)} remains reserved.`)
    }
    report = scrub(report.trim())
    if (this.isClosing) return { state: 'stopped', report, branch: job.branch, commit: job.commit, changed: job.changed, note: held > 0 ? scrub(notes.join('\n')) : ON_AGAIN }

    // Half of the work is worth having too, also after a stop.
    let landed: { readonly branch: string, readonly commit: string, readonly changed: string, readonly left: string } | undefined
    if (isAtWork) {
      try {
        landed = await landWork(workspace, job.project, job.id, agent.name, await packUpThere(launch, job.id, given))
        if (landed !== undefined && landed.left !== '') notes.push(`Left out, because a file like this belongs to the owner alone or Git ignores it here: ${landed.left}`)
      } catch (error) {
        state = 'failed'
        notes.push(`Its work could not be brought back: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // What came back in an earlier round is still there when this one brought nothing.
    return { state, report, branch: landed?.branch ?? job.branch, commit: landed?.commit ?? job.commit, changed: scrub(landed?.changed ?? job.changed), note: scrub(notes.join('\n')).slice(0, 4000) }
  }
}
