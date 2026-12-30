/**
 * The agent as the rest of Nyx sees it. It puts the parts together when it starts, takes them apart when it stops, and
 * passes every question on to the part that answers it. What happens in a turn stands under `turn/`.
 * @module @nyx-os/agent/service
 */

import { RECEIPT_CONFLICT } from './receipt.ts'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { HerBrowser, LoginBook, type BrowserAddress } from '@nyx-os/browser'
import { BaseNyxService, PersonalVault, publicAddress, scopeOf, scopedEgressPort, setScopedRoute, type CredentialsVault, type Disposer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import { privateTo } from '@nyx-os/memory'
import { dayKey } from '@nyx-os/router'
import type { PendingImApproval } from '@nyx-os/sentinel'
import { changeIntent, changePath, type FileChange, type FileChangeState, LocalWorkspace, type OpenFile, type Workspace, type WorkspaceFile } from '@nyx-os/workspace'
import type { NyxGoalsService } from './goals/index.ts'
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
import { namedIn, toolsOfHelper, TeammateStore, type TeammateRecord, type UpsertTeammateInput } from './teammates.ts'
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
  private readonly browsers = new Map<string, HerBrowser>()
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
    const fileVault = kernel.get<CredentialsVault>('vault')
    const parts: AgentParts = new AgentParts({
      kernel,
      options: this.opts,
      workspace: this.opts.workspace ?? new LocalWorkspace({ root }),
      store: new AgentSessionStore(dbPath),
      runs: new RunStore(dbPath),
      teammates: new TeammateStore(dbPath, (): string => dayKey(parts.ownerTimeZone())),
      skills: new SkillStore({ skillsDir: this.opts.skillsDir ?? join(root, '.nyx-skills'), dbPath }),
      library: new LibraryStore({ vault: fileVault, artifactsDir: this.opts.artifactsDir ?? join(root, '.nyx-artifacts'), dbPath }),
      sources: new SourceBook(dbPath),
      received: this.opts.receivedDir === undefined ? undefined : new ReceivedFiles(this.opts.receivedDir, fileVault),
    })
    if (parts.memory) this.disposers.push(parts.memory.learned.verifyTrialAnswers((chat, messageId, source) => {
      const row = parts.store.getMessage(messageId)
      return row?.sessionId === chat && row.role === 'assistant' && !row.fromWork && row.toolCalls.length === 0 &&
        row.content.trim() !== '' && privateTo(row.helperId) === source.scope &&
        row.contextRefs?.some(ref => ref.kind === 'rule' && ref.id === source.id && ref.scope === source.scope && ref.version === source.version) === true
    }))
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
      () => { for (const browser of this.browsers.values()) browser.close(); this.browsers.clear() },
    )
    const web = createWebSlots(parts)
    for (const ability of ownAbilities(web)) this.disposers.push(parts.abilities.add(ability))
    if (this.opts.registerTools !== false && parts.tools !== undefined) {
      void this.browser.missing()
      this.disposers.push(...createOwnTools(parts, parts.tools, {
        helpers,
        live,
        browser: this.browser,
        browserFor: id => this.browserFor(id),
        personalVault: () => this.personalVault,
        bindBrowser: (id, via) => this.bindBrowser(id, via),
        wasOwnersSite: (host, path) => this.browser.logins.isUsedByOwner(host, path) || this.listTeammates().some(bot => this.browserFor(bot.id).logins.isUsedByOwner(host, path)),
        startPlan: id => plans.start(id),
        deleteHelper: id => this.deleteTeammate(id),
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

  /** Shared owner vault for encrypted payment cards and contact/shipping/identity profiles. */
  get personalVault(): PersonalVault {
    const kernel = this.kernelRef
    if (!kernel) throw new Error('Nyx is not running.')
    return new PersonalVault(
      () => kernel.require<CredentialsVault>('vault'),
      () => kernel.require<SettingsStore>('settings'),
    )
  }

  /** The original profile belongs to the main Bot alone. Deleted Bot IDs are never reused. */
  get browser(): HerBrowser { return this.browserFor('') }

  browserFor(id: string): HerBrowser {
    if (id !== '' && !this.parts.teammates.get(id)) throw new Error('This Bot is no longer available.')
    const existing = this.browsers.get(id)
    if (existing) return existing
    const kernel = this.kernelRef
    if (!kernel) throw new Error('Nyx is not running.')
    const settings = (): SettingsStore => kernel.require<SettingsStore>('settings')
    const vault = (): CredentialsVault => kernel.require<CredentialsVault>('vault')
    const secret = (name: string): string | undefined => kernel.get<CredentialsVault>('vault')?.resolve(name) ?? process.env[name]
    const base = this.opts.browser ?? { url: secret('NYX_CDP_URL') ?? secret('SOVEREIGN_BROWSER_CDP_URL') ?? 'http://127.0.0.1:9222' }
    const profile = id === '' ? '' : scopeOf('browser', id)
    const address: BrowserAddress = {
      ...base, ...(profile ? { profile } : {}),
      ...(base.door ? { egressPort: () => scopedEgressPort('browser', id, settings()) } : {}),
    }
    const browser = new HerBrowser({
      address, workspace: (): Workspace => this.parts.workspace,
      ...(id ? { downloadFolder: `downloads/${id}` } : {}),
      logins: new LoginBook(vault, settings, profile),
      personalVault: new PersonalVault(vault, settings),
      settings,
    })
    this.browsers.set(id, browser)
    return browser
  }

  /** An owner request refers to the Bot that is currently handing off this session, including delegated turns. */
  handoffBot(sessionId: string): string | undefined {
    const matches = [...this.browsers].filter(([, browser]) => browser.handoffs.includes(sessionId))
    return matches.length === 1 ? matches[0]?.[0] : undefined
  }

  async bindBrowser(id: string, via: string, proxy?: unknown): Promise<void> {
    const settings = this.kernelRef?.require<SettingsStore>('settings')
    if (!settings) throw new Error('Nyx is not running.')
    const browser = this.browserFor(id)
    await setScopedRoute('browser', id, via, settings, () => browser.stopForRouteChange(), proxy)
  }

  // Turns and their runs.

  /** Start a turn and wait for its answer. */
  async chat(req: AgentChatRequest): Promise<AgentChatResult> {
    const { result } = this.startRun(req)
    if (result === undefined) throw new Error('This message was sent before. Follow its run instead.')
    return result
  }

  startRun(req: AgentChatRequest): ReturnType<LiveRuns['start']> {
    if (req.clientKey !== undefined && this.parts.kernel.get<NyxGoalsService>('goals')?.hasReceipt(req.clientKey)) throw new Error(RECEIPT_CONFLICT)
    return this.on.live.start(req)
  }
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

  /** A task started by the owner in a bot's composer, outside the turn inbox. */
  get backgroundTasksEnabled(): boolean {
    return this.parts.kernel.get<NyxGoalsService>('goals')?.canSchedule === true
  }

  startBackground(chat: string, clientKey: string, wish: string, limitUsd?: number): string {
    const { store, teammates, kernel } = this.parts
    const goals = kernel.get<NyxGoalsService>('goals')
    if (!goals?.canSchedule) throw new Error('Background tasks are off. Enable Goals to start a task.')
    if (!clientKey || clientKey.length > 100 || !wish || wish.length > 20_000) throw new Error('A task needs a request ID and up to 20,000 characters.')
    if (this.parts.runs.byClientKey(clientKey)) throw new Error(RECEIPT_CONFLICT)
    const bot = chat === 'app-main' ? undefined : teammates.list().find(item => chat === `app-with-${item.id}--main`)
    if (chat !== 'app-main' && !bot) throw new Error('Open a current bot to start a task.')
    if (!bot && namedIn(wish, teammates.list())) throw new Error('Open the named bot to start its task.')
    if ((store.getSession(chat)?.audience ?? 'private') !== 'private') throw new Error('Open a private conversation to start a task.')
    // Freeze the selected bot's current tool ceiling. Its current permissions
    // are checked again on each turn, including after a restart.
    const tools = bot && toolsOfHelper(bot)
    return goals.begin({
      chat, clientKey, title: wish.split('\n')[0] || wish, wish, ...(limitUsd === undefined ? {} : { limitUsd }),
      helper: bot?.id ?? '', ...(tools === undefined ? {} : { tools: new Set(tools) }),
    }, () => { store.ensureSession({ id: chat, title: wish.slice(0, 60), role: bot?.role ?? 'coordinator' }) }).id
  }

  listSessions(limit?: number): SessionRecord[] { return this.parts.store.listSessions(limit) }
  ownerChats(options?: Parameters<AgentSessionStore['ownerChats']>[0]): ReturnType<AgentSessionStore['ownerChats']> { return this.parts.store.ownerChats(options) }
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
    const deleted = this.parts.store.deleteSession(sessionId)
    if (deleted) this.parts.memory?.learned.checkTrials({ deletedChat: sessionId })
    return deleted
  }

  // Plans.

  listScheduledTasks(): ScheduledTaskRecord[] { return this.parts.store.listScheduledTasks() }
  confirmsSchedule(session: string, call: string, helper: string, input: string): boolean {
    return this.parts.store.confirmsSchedule(session, call, helper, input)
  }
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
  deleteTeammate(id: string): boolean {
    if (!this.parts.teammates.delete(id)) return false
    const browser = this.browsers.get(id)
    this.browsers.delete(id)
    if (browser) void browser.stopForRouteChange().catch(() => browser.close())
    return true
  }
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
  async inspectChange(tool: string, input: string, change: FileChange, signal: AbortSignal): Promise<FileChangeState> {
    const { workspace } = this.parts
    const args = JSON.parse(input) as Record<string, unknown>
    const path = changePath(workspace.root, args.path)
    if (path !== change.path || changeIntent(tool, args, path) !== change.intent) return 'unknown'
    return workspace.inspectChange(change, signal)
  }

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
