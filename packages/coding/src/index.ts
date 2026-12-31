/**
 * @nyx-os/coding — Coding agents of others, such as Claude Code and Codex, that work for her on a copy of a project.
 * @module @nyx-os/coding
 */

import { posix } from 'node:path'
import { BaseNyxService, Slot, offerAbility, readSlotOrder, type CredentialsVault, type Disposer, type AbilityRegistry, type NyxKernel, type NyxService, type NyxToolCallContext, type SettingsStore, type ToolRegistry } from '@nyx-os/kernel'
import type { NyxPulseService } from '@nyx-os/pulse'
import type { NyxRouterService } from '@nyx-os/router'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { CODING_SLOT, type CodingAgent, type ProgramCall, type ProgramLine } from '@nyx-os/slots'
import type { Workspace } from '@nyx-os/workspace'
import { canMeter } from './meter.ts'
import { CodingDesk, programName, startAs } from './desk.ts'
import { KeyDoor } from './key-door.ts'
import { previewChanges } from './parcel.ts'
import { SignIns } from './sign-in.ts'
import { CodingStore } from './store.ts'
import { createCodingTools } from './tools.ts'
import type { AgentView, CodingJob, SignInView } from './types.ts'

export type * from './types.ts'

const ABILITY = 'coding-agents'
/** The agents that the owner signed in with their own program. */
const SIGNED_IN = 'codingSignedIn'
const NOT_APART = 'Coding agents work only where your programs are kept apart: in a container, as on a server that was set up with the install script, or behind walls on a Linux computer. There they get nothing of the owner\'s but the project.'

export interface NyxCodingOptions {
  readonly dbPath?: string
  readonly workspace: Workspace
}

export class NyxCodingService extends BaseNyxService {
  private readonly options: NyxCodingOptions
  private readonly disposers: Disposer[] = []
  private readonly slot: Slot<CodingAgent>
  private readonly signIns: SignIns
  /** The questions of agents that wait for an answer right now. */
  private readonly asking = new Set<string>()
  /** The agent that the last question about a project named. */
  private readonly askedAbout = new Map<string, string>()
  private kept: { readonly store: CodingStore, readonly desk: CodingDesk, readonly keys: KeyDoor } | undefined

  constructor(options: NyxCodingOptions) {
    super('coding')
    this.options = options
    this.slot = new Slot<CodingAgent>({ id: CODING_SLOT, secret: name => this.secret(name), order: () => readSlotOrder(this.settings, CODING_SLOT) })
    this.signIns = new SignIns(options.workspace, (agent) => { this.noteSignIn(agent, true) })
  }

  private get settings(): SettingsStore | undefined { return this.kernelRef?.get<SettingsStore>('settings') }
  private secret(name: string): string | undefined { return this.kernelRef?.get<CredentialsVault>('vault')?.resolve(name) }
  private get on(): { readonly store: CodingStore, readonly desk: CodingDesk } {
    if (this.kept === undefined) throw new Error('The desk for coding agents is closed, because Nyx is not running.')
    return this.kept
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    const store = new CodingStore(this.options.dbPath ?? ':memory:')
    for (const { id, state } of store.list(200)) if (state === 'working') store.change(id, { state: 'stopped', note: store.held(id) > 0 ? 'A provider receipt was interrupted. The full reservation is still held.' : 'Nyx was started again in the middle of it. With op: go_on it goes on from what stands in its copy.', endedAt: Date.now() })
    const tools = kernel.get<ToolRegistry>('tools')
    const keys = new KeyDoor(this.options.workspace, this.settings)
    const desk = new CodingDesk({
      store, workspace: this.options.workspace, settings: this.settings,
      redact: value => kernel.get<CredentialsVault>('vault')?.redact(value) ?? value,
      lend: (agent, key, reserve) => keys.open(agent, key, reserve),
      sharedLimit: sessionId => this.sharedLimit(sessionId),
      keyOf: agent => this.secret(agent.key.name)?.trim() ?? '',
      signedOut: (agent) => { this.noteSignIn(agent, false) },
      ask: async (job, agent, step, callId, signal) => {
        if (tools === undefined) return { ok: false, output: 'Nobody is there to ask.' }
        this.asking.add(callId)
        try {
          return await tools.invoke('coding_agent_step', { agent: agent.name, job: job.id, what: step.what, title: step.title, ...(step.command === '' ? {} : { command: step.command }) }, { sessionId: job.sessionId, actor: 'nyx', delegated:true, workSession:job.sessionId, runId: job.id, callId, signal })
        } finally { this.asking.delete(callId) }
      },
      spend: (job, agent, usd) => kernel.get<NyxRouterService>('router')?.noteCost({ provider: agent.company.toLowerCase(), model: agent.id, sessionId: job.sessionId, costUsd: usd }) ?? true,
      ended: (job, wasAwaited) => { this.tell(job, wasAwaited) },
    })
    this.kept = { store, desk, keys }
    const agentKeys = (): CodingAgent['key'][] => this.slot.makers.map(({ key }) => key)
    this.disposers.push(offerAbility(kernel, {
      id: ABILITY, order: 92, name: 'Coding agents', startsOff: true,
      about: 'Lets Claude Code, Codex or another coding agent work on a copy of a project, and looks over what comes back.',
      tools: /^coding_agent/, words: /\b(?:claude code|codex|antigravity|freehand|gemini cli|coding agent)\b|编程助手|写代码/i,
      isInUse: () => this.agents().some(({ isReady }) => isReady),
      now: () => this.agents().filter(({ isReady }) => isReady).map(({ name }) => name).join(', '),
      slots: [this.slot],
      get keys() { return agentKeys() },
    }))
    if (tools !== undefined) this.disposers.push(...createCodingTools(this).map(tool => tools.register(tool)))
    // A newly enabled daily limit also applies to the next step of jobs already in progress.
    this.disposers.push(kernel.on('router:hard-limit', () => { desk.stopPaid() }))
    // What the owner switches off, stops.
    this.disposers.push(kernel.on('abilities:changed', () => { if (kernel.get<AbilityRegistry>('abilities')?.isOn(ABILITY) === false) void desk.stopAll() }))
  }

  override async stop(): Promise<void> {
    this.signIns.stop()
    const { kept } = this
    this.kept = undefined
    await kept?.desk.close()
    kept?.keys.close()
    kept?.store.close()
    while (this.disposers.length > 0) this.disposers.pop()?.()
    await super.stop()
  }

  // What she and the owner see.

  agents(): AgentView[] {
    const signedIn = this.signedIn()
    return this.slot.makers.map((agent) => {
      const hasKey = Boolean(this.secret(agent.key.name)?.trim())
      const isSignedIn = signedIn.includes(agent.id)
      return {
        id: agent.id, name: agent.name, company: agent.company, plan: agent.signIn?.plan ?? '',
        key: { name: agent.key.name, label: agent.key.label, page: agent.key.page ?? '' },
        hasKey, isSignedIn, isReady: hasKey ? canMeter(agent.provider) : isSignedIn, isWorking: this.kept?.desk.workOf(agent.id) !== undefined,
      }
    })
  }
  nameOf(agentId: string): string { return this.slot.makers.find(({ id }) => id === agentId)?.name ?? agentId }
  get isPossible(): boolean { return this.options.workspace.isSeparate() }

  /** The one that is meant, or the only one that is ready. */
  private agentFor(asked: string): CodingAgent {
    const ready = new Set(this.agents().filter(({ isReady }) => isReady).map(({ id }) => id))
    if (asked !== '') {
      const named = this.slot.makers.find(({ id, name }) => id === asked.toLowerCase() || name.toLowerCase() === asked.toLowerCase())
      if (named === undefined) throw new Error(`Nobody here is called "${asked}". There are ${this.slot.makers.map(({ name }) => name).join(', ')}.`)
      if (!ready.has(named.id) && this.secret(named.key.name)?.trim() && !canMeter(named.provider)) throw new Error(`${named.name} requires a metered provider for a paid key.`)
      if (!ready.has(named.id)) throw new Error(`${named.name} isn't connected. The owner does that in the app under Settings, Coding agents.`)
      return named
    }
    const all = this.slot.makers.filter(({ id }) => ready.has(id))
    if (all[0] === undefined) throw new Error('No coding agent is connected. The owner connects one in the app under Settings, Coding agents.')
    if (all.length > 1) throw new Error(`Say in \`agent\` which one: ${all.map(({ name }) => name).join(' or ')}.`)
    return all[0]
  }

  /** Why no agent can work now. */
  missing(asked: string): string | undefined {
    if (!this.isPossible) return NOT_APART
    try { this.agentFor(asked) } catch (error) { return error instanceof Error ? error.message : String(error) }
    return undefined
  }

  /** The folder as it is written everywhere, so that one yes counts for one project. */
  private projectAt(asked: string): string {
    const { root } = this.options.workspace
    const project = posix.relative(root, posix.resolve(root, asked))
    if (asked === '' || project === '' || project.startsWith('..')) throw new Error('Name the folder of one project in your workspace.')
    return project
  }

  /** The question to the owner, the first time that a company gets to see a project. */
  whyAsk(asked: string, folder: string): string | undefined {
    try {
      const [agent, project] = [this.agentFor(asked), this.projectAt(folder)]
      if (this.on.store.mayHave(agent.id, project)) return undefined
      this.askedAbout.set(project, agent.id)
      return `Nyx wants to give ${agent.name} a copy of the project "${project}", so ${agent.company} gets to see it. What Git ignores, and files with keys such as .env, stay here. After a yes, ${agent.name} may work on this project whenever it helps.`
    } catch { return undefined }
  }

  // The jobs.

  begin({ agent: asked, project: folder, task, minutes }: { readonly agent: string, readonly project: string, readonly task: string, readonly minutes: number }, step: Pick<NyxToolCallContext, 'sessionId' | 'runId' | 'callId'>): CodingJob {
    if (!this.isPossible) throw new Error(NOT_APART)
    const [agent, project] = [this.agentFor(asked), this.projectAt(folder)]
    this.needNoSignIn(agent)
    const usd = this.jobBudgetUsd(agent, step.sessionId)
    // The question belongs to the shield. This only makes sure that it was asked, and about this very agent.
    if (!this.on.store.mayHave(agent.id, project) && !(this.askedAbout.get(project) === agent.id && this.kernelRef?.get<NyxSentinelService>('sentinel')?.hasYes(step, 'coding_agent') === true)) throw new Error(`The owner hasn't said yet that ${agent.name} may see "${project}". Start it again, and they are asked.`)
    const job = this.on.desk.begin(agent, { project, task: task.slice(0, 50_000), sessionId: step.sessionId }, { minutes, usd })
    this.askedAbout.delete(project)
    this.on.store.letHave(agent.id, project, Date.now())
    this.changed()
    return job
  }

  goOn({ id, task, sessionId, minutes }: { readonly id: string, readonly task: string, readonly sessionId: string, readonly minutes: number }): CodingJob {
    if (!this.isPossible) throw new Error(NOT_APART)
    const job = this.need(id)
    const agent = this.agentFor(job.agent)
    if (job.state === 'working') throw new Error(`${agent.name} still works on it.`)
    // The owner can have signed out in the meantime, and with that taken back what they allowed.
    if (!this.on.store.mayHave(agent.id, job.project)) throw new Error(`${agent.name} may not have this project any more. Start a new job, and the owner is asked again.`)
    this.needNoSignIn(agent)
    const usd = this.jobBudgetUsd(agent, sessionId)
    const again = this.on.desk.goOn(agent, job, task.slice(0, 50_000), sessionId, { minutes, usd })
    this.changed()
    return again
  }

  wait(id: string, ms: number, sessionId: string, signal?: AbortSignal): Promise<CodingJob> { return this.on.desk.wait(id, ms, sessionId, signal) }
  async stopJob(id: string): Promise<CodingJob> { return this.on.desk.stop(id) }
  need(id: string): CodingJob { return this.on.store.need(id) }
  list(limit?: number): CodingJob[] { return this.on.store.list(limit) }
  nowOf(id: string): string { return this.on.desk.nowOf(id) }
  /** Whether an agent waits for the answer to this step. She can't give herself one. */
  isAsking(callId: string): boolean { return this.asking.has(callId) }

  /** Paid CLIs cannot reserve against a shared limit. Only the router knows whether one applies. */
  private sharedLimit(sessionId: string): string | undefined {
    const router = this.kernelRef?.get<NyxRouterService>('router')
    if (router?.isUsedUp() === true) return 'What may be spent on one day is used up. Paid coding agents can work again tomorrow.'
    const limited = router?.hasHardLimit?.(sessionId)
    if (limited === false) return undefined
    return limited === true ? 'A paid key cannot guarantee the shared spending limit. Use a flat-rate sign-in or work here with Nyx.' : 'Nyx could not verify the shared spending limit. Paid coding agents cannot start.'
  }

  /** A missing job cap disables only the ceiling. Every paid request still needs a price and a receipt. */
  private jobBudgetUsd(agent: CodingAgent, sessionId: string): number | undefined {
    if (!this.secret(agent.key.name)?.trim()) return undefined
    if (!canMeter(agent.provider)) throw new Error(`${agent.name} has no verified per-request spending limit. Use a flat-rate sign-in or work here with Nyx.`)
    const problem = this.sharedLimit(sessionId)
    if (problem) throw new Error(problem)
    const raw = this.settings?.get('codingJobBudgetUsd') ?? process.env.NYX_CODING_JOB_BUDGET_USD
    if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return undefined
    const parsed = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : Number.NaN
    if (parsed === 0) return undefined
    if (!Number.isFinite(parsed) || parsed < 0.000001) throw new Error('Invalid coding job budget. Use a positive USD amount or remove the setting.')
    return Math.min(50, parsed)
  }

  /** Render the committed changes only on request. A moved or deleted branch cannot change the preview. */
  async preview(id: string, commit: string): Promise<{ text: string, truncated: boolean }> {
    const job = this.need(id)
    if (job.state === 'working' || !commit || job.commit !== commit) throw new Error('The job changed. Open its result again.')
    return previewChanges(this.options.workspace, job.project, commit)
  }
  private needNoSignIn(agent: CodingAgent): void { if (this.signIns.isRunning(agent.id)) throw new Error(`The owner is just signing in to ${agent.name}. Wait until that is done.`) }

  private tell(job: CodingJob, wasAwaited: boolean): void {
    this.changed()
    if (wasAwaited || this.kept === undefined) return
    const name = this.nameOf(job.agent)
    const title = job.state === 'done' ? `${name} is done` : `${name} stopped`
    const body = `It worked on ${job.project}. ${job.branch === '' ? 'No branch was returned.' : `The changes are on ${job.branch}.`} Tests are unverified. Open the result to review it.`
    // The news stands in the chat where she started it too. What the agent itself wrote isn't in it.
    const agent = this.kernelRef?.get<NyxService & { tellInChat?(sessionId: string, words: string, about: { readonly fromWork: string, readonly marks: string }): boolean }>('agent')
    const stands = agent?.tellInChat?.(job.sessionId, `**${title}**\n\n${body}`, { fromWork: job.id, marks: `project:${job.id}` }) === true
    void this.kernelRef?.get<NyxPulseService>('pulse')?.notify({
      title, body, urgency: 'normal', source: 'coding', tags: ['coding', job.state, `coding:${job.id}`, ...(stands ? [`chat:${job.sessionId}`] : [])],
    }).catch(() => undefined)
  }
  private changed(): void { this.kernelRef?.emit('coding:changed', {}) }

  // Signing in.

  private signedIn(): readonly string[] {
    const saved = this.settings?.get(SIGNED_IN)
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []
  }
  /** Whether the owner completed an official CLI subscription sign-in for this agent. */
  isSignedIn(agentId: string): boolean {
    return this.signedIn().includes(agentId)
  }
  /** Clear a recorded sign-in after a CLI reports an expired or revoked session. */
  markSignedOut(agentId: string): void {
    const agent = this.slot.makers.find(maker => maker.id === agentId)
    if (agent !== undefined && this.signedIn().includes(agent.id)) {
      this.noteSignIn(agent, false)
    }
  }
  /** Launch an official subscription CLI inside the agent's isolated UID and home directory. */
  async launchPlanCli(agentId: string, program: ProgramCall): Promise<ProgramLine> {
    if (!this.isPossible) throw new Error(NOT_APART)
    const agent = this.needAgent(agentId)
    return startAs(this.options.workspace, agent, this.settings)(program)
  }
  private noteSignIn(agent: CodingAgent, isIn: boolean): void {
    this.kept?.desk.forgetSession(agent.id)
    this.settings?.set(SIGNED_IN, [...this.signedIn().filter(id => id !== agent.id), ...(isIn ? [agent.id] : [])])
    this.changed()
  }
  private needAgent(id: string): CodingAgent {
    const agent = this.slot.makers.find(maker => maker.id === id)
    if (agent === undefined) throw new Error('There is no such agent.')
    return agent
  }

  get signInView(): SignInView | undefined { return this.signIns.view }
  async signIn(id: string): Promise<void> {
    if (!this.isPossible) throw new Error(NOT_APART)
    const agent = this.needAgent(id)
    if (this.on.desk.workOf(id) !== undefined) throw new Error(`${agent.name} is at work. Wait until it is done, or stop it.`)
    this.on.desk.forgetSession(agent.id)
    await this.signIns.begin(agent, this.settings)
  }
  saySignIn(words: string): void { this.signIns.say(words) }
  stopSignIn(): void { this.signIns.stop() }

  /** Everything of this agent goes: its sign-in, its copies of projects, and what the owner allowed it. */
  async signOut(id: string): Promise<void> {
    const agent = this.needAgent(id)
    if (this.signIns.isRunning(id)) this.signIns.stop()
    const job = this.on.desk.workOf(id)
    if (job !== undefined) await this.on.desk.stop(job.id)
    await this.options.workspace.forgetProgram(programName(agent))
    for (const jobId of this.on.store.homes(agent.id)) {
      await this.options.workspace.forgetProgram(programName(agent, jobId))
      this.on.store.cleared(jobId)
    }
    this.on.store.forget(id)
    this.noteSignIn(agent, false)
  }
}
