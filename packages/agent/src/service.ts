/**
 * The agent as the rest of Nyx sees it. It puts the parts together when it starts, takes them apart when it stops, and
 * passes every question on to the part that answers it. What happens in a turn stands under `turn/`.
 * @module @nyx-os/agent/service
 */

import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { HerBrowser, LoginBook } from '@nyx-os/browser'
import { BaseNyxService, publicAddress, type CredentialsVault, type Disposer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import { dayKey } from '@nyx-os/router'
import type { PendingImApproval } from '@nyx-os/sentinel'
import { LocalWorkspace, type OpenFile, type Workspace, type WorkspaceFile } from '@nyx-os/workspace'
import { Helpers, type Handoff, type HandoffResult } from './helpers.ts'
import { IdleWork, isKeyMissing } from './idle.ts'
import { LibraryStore } from './library.ts'
import { LiveRuns } from './live-runs.ts'
import { createWebSlots, ownAbilities } from './own-abilities.ts'
import { AgentParts } from './parts.ts'
import { Plans } from './plans.ts'
import { ReceivedFiles } from './received-files.ts'
import { RunStore, type RunRecord, type RunStreamEvent } from './runs.ts'
import { AgentSessionStore, type ScheduledTaskRecord, type SessionRecord, type StoredMessageRecord } from './session-store.ts'
import { SkillStore, type PendingSkillDiff, type SkillEntry } from './skills.ts'
import { SourceBook } from './sources.ts'
import { describeSurroundings } from './surroundings.ts'
import { TeammateStore, type TeammateRecord, type UpsertTeammateInput } from './teammates.ts'
import { MemoryView } from './turn/remembered.ts'
import { runTurn } from './turn/index.ts'
import type { AgentChatEvent, AgentChatRequest, AgentChatResult, NyxAgentOptions, OpenRun } from './types.ts'
import { createOwnTools } from './weapons/index.ts'
import { noteOutcome } from './work-kind.ts'

const NOT_STARTED = 'NyxAgentService has not been started.'
/** At the end the runs get this long to write down where they are. */
const LAST_WORDS_MS = 3000

/** Everything that exists only while she runs. */
interface Running {
  readonly parts: AgentParts
  readonly live: LiveRuns
  readonly helpers: Helpers
  readonly plans: Plans
  readonly idle: IdleWork
}

export class NyxAgentService extends BaseNyxService {
  private readonly opts: NyxAgentOptions
  private readonly disposers: Disposer[] = []
  private running: Running | undefined
  private browserInstance: HerBrowser | undefined
  private generatedShareSecret: string | undefined

  constructor(options: NyxAgentOptions = {}) {
    super('agent')
    this.opts = options
  }

  private get on(): Running {
    if (this.running === undefined) throw new Error(NOT_STARTED)
    return this.running
  }

  private get parts(): AgentParts { return this.on.parts }
  /** Nothing new can begin any more. */
  get isStopping(): boolean { return this.running?.parts.isStopping !== false }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    const dbPath = this.opts.dbPath ?? ':memory:'
    const root = this.opts.workspaceRoot ?? this.opts.workspace?.root ?? process.cwd()
    const parts: AgentParts = new AgentParts({
      kernel,
      options: this.opts,
      workspace: this.opts.workspace ?? new LocalWorkspace({ root }),
      store: new AgentSessionStore(dbPath),
      runs: new RunStore(dbPath),
      teammates: new TeammateStore(dbPath, (): string => dayKey(parts.ownerTimeZone())),
      skills: new SkillStore({ skillsDir: this.opts.skillsDir ?? join(root, '.nyx-skills'), dbPath }),
      library: new LibraryStore({ artifactsDir: this.opts.artifactsDir ?? join(root, '.nyx-artifacts'), dbPath }),
      sources: new SourceBook(dbPath),
      received: this.opts.receivedDir === undefined ? undefined : new ReceivedFiles(this.opts.receivedDir),
    })
    const chat = async (req: AgentChatRequest): Promise<AgentChatResult> => this.chat(req)
    const helpers = new Helpers(parts, chat, runId => live.depthOf(runId))
    const live: LiveRuns = new LiveRuns(parts, (ctx, run, req, resumed) => helpers.countSpending(run.sessionId, req.teammateId, () => noteOutcome(parts, run, () => runTurn(ctx, run, req, resumed))))
    const plans = new Plans(parts, live, chat)
    const idle = new IdleWork(parts, live)
    this.running = { parts, live, helpers, plans, idle }
    if (parts.teammates.movedFromHome.length > 0) {
      parts.settings?.set('helpersFromHome', parts.teammates.movedFromHome)
      parts.teammates.leaveHome()
    }

    this.disposers.push(
      kernel.on<PendingImApproval>('sentinel:approval-requested', (question) => { live.noteQuestion(question) }),
      kernel.on<PendingImApproval>('sentinel:approval-waiting-again', (question) => { live.noteQuestion(question) }),
      kernel.on<{ code: string, status: string }>('sentinel:approval-resolved', (answer) => { live.noteAnswer(answer) }),
      kernel.on<{ sessionId?: string, costUsd: number }>('router:usage', ({ sessionId, costUsd }) => { helpers.noteSpending(sessionId, costUsd) }),
      ...describeSurroundings(parts, () => this.browser.isThere),
      () => { this.browserInstance?.close(); this.browserInstance = undefined },
    )
    const web = createWebSlots(parts)
    for (const ability of ownAbilities(web)) this.disposers.push(parts.abilities.add(ability))
    if (this.opts.registerTools !== false && parts.tools !== undefined) {
      void this.browser.missing()
      this.disposers.push(...createOwnTools(parts, parts.tools, {
        helpers,
        live,
        browser: this.browser,
        startPlan: id => plans.start(id),
        saveHelper: input => this.upsertTeammate(input),
        shareSecret: () => this.shareSecret(),
        addressForOthers: () => this.addressForOthers(),
        noteLibraryChange: (id) => { this.noteLibraryChange(id) },
        web,
      }))
    }

    const intervalMs = this.opts.schedulerIntervalMs ?? 30_000
    if (intervalMs > 0) {
      const timer = setInterval(() => {
        void this.runDueScheduledTasks().catch(() => undefined)
        void idle.look().catch(() => undefined)
      }, intervalMs)
      timer.unref?.()
      this.disposers.push(() => { clearInterval(timer) })
    }
  }

  override async stop(): Promise<void> {
    const { running } = this
    if (running !== undefined) {
      const { parts, live } = running
      parts.isStopping = true
      live.stopAll()
      await Promise.race([live.settled(), new Promise(resolve => setTimeout(resolve, LAST_WORDS_MS).unref())])
      while (this.disposers.length > 0) this.disposers.pop()?.()
      // One that came from outside is closed by whoever made it.
      if (this.opts.workspace === undefined) void parts.workspace.close()
      for (const store of [parts.sources, parts.library, parts.skills, parts.teammates, parts.runs, parts.store]) store.close()
      this.running = undefined
    }
    super.stop()
  }

  /** Her browser, with the owner's website logins. It connects when it is used for the first time. */
  get browser(): HerBrowser {
    const kernel = (): NyxKernel => {
      if (this.kernelRef === undefined) throw new Error('She is not running.')
      return this.kernelRef
    }
    const secret = (name: string): string | undefined => { const vault = this.kernelRef?.get<CredentialsVault>('vault'); return vault === undefined ? process.env[name] : vault.resolve(name) }
    this.browserInstance ??= new HerBrowser({
      address: this.opts.browser ?? { url: secret('NYX_CDP_URL') ?? secret('SOVEREIGN_BROWSER_CDP_URL') ?? 'http://127.0.0.1:9222' },
      workspace: (): Workspace => this.parts.workspace,
      logins: new LoginBook(() => kernel().require<CredentialsVault>('vault'), () => kernel().require<SettingsStore>('settings')),
      settings: () => kernel().require<SettingsStore>('settings'),
    })
    return this.browserInstance
  }

  // Turns and their runs.

  /** Start a turn and wait for its answer. */
  async chat(req: AgentChatRequest): Promise<AgentChatResult> {
    const { result } = this.startRun(req)
    if (result === undefined) throw new Error('This message was sent before. Follow its run instead.')
    return result
  }

  startRun(req: AgentChatRequest): ReturnType<LiveRuns['start']> { return this.on.live.start(req) }
  /** Stop everything that runs or waits in a conversation. */
  abortSession(sessionId: string): boolean { return this.on.live.stopSession(sessionId) }
  stopRun(runId: string): boolean { return this.on.live.stop(runId) }
  listRuns(options?: Parameters<RunStore['list']>[0]): RunRecord[] { return this.parts.runs.list(options) }
  openRuns(sessionId: string): OpenRun[] { return this.on.live.open(sessionId) }
  getRun(runId: string): RunRecord | undefined { return this.parts.runs.get(runId) }
  /** The run that a message with this key began before, with the words that she ended it with. */
  earlierRun(clientKey: string): { readonly run: RunRecord, readonly answer: StoredMessageRecord | undefined } | undefined {
    const run = this.parts.runs.byClientKey(clientKey)
    if (run === undefined) return undefined
    const isItsAnswer = ({ role, toolCalls, fromWork, createdAt }: StoredMessageRecord): boolean => role === 'assistant' && toolCalls.length === 0 && fromWork === undefined && createdAt >= run.createdAt && createdAt <= run.updatedAt
    return { run, answer: run.status === 'done' ? this.parts.store.listMessages(run.sessionId).findLast(isItsAnswer) : undefined }
  }
  followRun(runId: string, afterSeq: number, listener: (item: RunStreamEvent<AgentChatEvent>) => void, onEnd: () => void): (() => void) | undefined {
    return this.on.live.follow(runId, afterSeq, listener, onEnd)
  }
  /** Write into a chat what came of other work, though nobody asked there just now. */
  tellInChat(...about: Parameters<LiveRuns['tell']>): boolean { return this.on.live.tell(...about) }
  /** Words of the owner for a turn that is at work in this conversation. */
  passWords(...about: Parameters<LiveRuns['pass']>): boolean { return this.on.live.pass(...about) }
  /** Her words with an address behind each source, for wherever they are read outside of this conversation. */
  linkSources(sessionId: string, text: string): string { return this.parts.sources.link(sessionId, text) }
  lastSteps(sessionId: string): string[] { return this.on.live.lastSteps(sessionId) }
  resumeInterruptedRuns(now: number = Date.now()): number { return this.on.live.resumeInterrupted(now) }
  isKeyMissing(): Promise<boolean> { return isKeyMissing(this.parts) }
  ownerTimeZone(): string { return this.parts.ownerTimeZone() }
  lookBack(now: number = Date.now(), options: { readonly isAsked?: boolean } = {}): Promise<number> { return this.on.idle.lookBack(now, options) }

  // Conversations.

  listSessions(limit?: number): SessionRecord[] { return this.parts.store.listSessions(limit) }
  correctionTarget(sessionId: string, answerId?: number): ReturnType<AgentSessionStore['correctionTarget']> {
    return this.parts.store.correctionTarget(sessionId, answerId)
  }

  listMessages(sessionId: string, limit?: number, beforeId?: number): StoredMessageRecord[] {
    const view = new MemoryView(this.parts.memory)
    return this.parts.store.listMessages(sessionId, limit, beforeId).map(row => view.question(row))
  }
  renameSession(sessionId: string, title: string): boolean { return this.parts.store.renameSession(sessionId, title) }
  searchSessions(query: string, limit: number = 15): { sessionId: string; messageId: number; snippet: string }[] { return this.parts.store.searchMessages(query, limit) }
  /** Make sure that there is a chat with this name. */
  openChat(id: string, title: string): void { this.parts.store.ensureSession({ id, title }) }
  deleteSession(sessionId: string): boolean {
    this.on.live.forgetSession(sessionId)
    this.parts.received?.forget(sessionId)
    this.parts.sources.forget(sessionId)
    return this.parts.store.deleteSession(sessionId)
  }

  // Plans.

  listScheduledTasks(): ScheduledTaskRecord[] { return this.parts.store.listScheduledTasks() }
  deleteScheduledTask(id: string): boolean { return this.parts.store.deleteScheduledTask(id) }
  scheduleTask(input: Parameters<AgentSessionStore['scheduleTask']>[0]): ScheduledTaskRecord { return this.parts.store.scheduleTask(input) }
  updateScheduledTask(id: string, input: Parameters<AgentSessionStore['scheduleTask']>[0]): ScheduledTaskRecord | undefined { return this.parts.store.updateTask(id, input) }
  pauseScheduledTask(id: string, isPaused: boolean): boolean { return this.parts.store.setTaskEnabled(id, !isPaused) }
  startScheduledTask(id: string): boolean { return this.on.plans.start(id) }
  runDueScheduledTasks(now: number = Date.now()): Promise<number> { return this.on.plans.runDue(now) }
  callHook(secret: string, body: string, now: number = Date.now()): 'started' | 'unknown' | 'busy' { return this.on.plans.call(secret, body, now) }

  // Helpers.

  upsertTeammate(input: UpsertTeammateInput): TeammateRecord {
    const helper = this.parts.teammates.upsert(input)
    // It is made again with the first file in it, so a workspace that is still starting is no problem.
    void this.parts.workspace.makeFolder(helper.workspaceSubdir).catch(() => undefined)
    return helper
  }
  listTeammates(): TeammateRecord[] { return this.parts.teammates.list() }
  deleteTeammate(id: string): boolean { return this.parts.teammates.delete(id) }
  handoffToTeammate(input: Handoff): Promise<HandoffResult> { return this.on.helpers.handOver(input) }

  // Skills.

  listSkills(): SkillEntry[] { return this.parts.skills.listSkills() }
  /** Write or change a skill as the owner wants it. */
  saveSkill(slug: string | undefined, input: Parameters<SkillStore['save']>[1]): SkillEntry { return this.parts.skills.save(slug, input) }
  removeSkill(slug: string): boolean { return this.parts.skills.remove(slug) }
  /** Everything about its versions. */
  get skills(): Pick<SkillStore, 'earlier' | 'bringBack' | 'listGone' | 'forgetForGood' | 'forgetVersion'> { return this.parts.skills }
  listPendingSkillDiffs(): PendingSkillDiff[] { return this.parts.skills.listPendingDiffs() }
  decideSkillDiff(diffId: string, decision: 'approve' | 'reject'): PendingSkillDiff | undefined { return this.parts.skills.decideDiff(diffId, decision) }

  // Her library and her files.

  /** Her pages and the trackers that she keeps with the owner. */
  get library(): LibraryStore { return this.parts.library }
  /** Open something in the library to everybody who has the link. */
  shareItem(id: string, hours: number) {
    const link = this.library.share(id, hours, this.shareSecret())
    this.noteLibraryChange(id)
    return link
  }
  verifyAndReadSharedArtifact(id: string, expSec: number, sig: string): { readonly ok: true, readonly title: string, readonly html: string } | { readonly ok: false, readonly reason: string } {
    if (!this.library.isLinkGood(id, expSec, sig, this.shareSecret())) return { ok: false, reason: 'invalid_or_expired_signature' }
    const page = this.library.render(id)
    return page === undefined ? { ok: false, reason: 'artifact_not_found' } : { ok: true, ...page }
  }
  noteLibraryChange(id: string): void { this.kernelRef?.emit('agent:library', { id }) }
  listFiles(limit?: number): Promise<WorkspaceFile[]> { return this.parts.workspace.list(limit) }
  openFile(path: string): Promise<OpenFile | undefined> { return this.parts.workspace.open(path) }

  /** The address of the server when others can reach it, not one that only works on this computer or in the owner's own tunnel. */
  addressForOthers(): string | undefined {
    const address = publicAddress(this.parts.settings, this.parts.secret('NYX_PUBLIC_URL'))
    return address === undefined || URL.parse(address)?.hostname === 'localhost' ? undefined : address
  }

  /** A random one of its own, so that no other key can make a share link and a share link gives no other key away. */
  private shareSecret(): string {
    const configured = this.opts.shareSecret ?? this.parts.secret('NYX_SHARE_SECRET')
    if (configured !== undefined) return configured
    this.generatedShareSecret ??= randomBytes(32).toString('base64url')
    this.parts.vault?.setSecret('NYX_SHARE_SECRET', this.generatedShareSecret)
    return this.generatedShareSecret
  }
}
