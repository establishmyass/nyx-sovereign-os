/**
 * @nyx-os/cli — Puts all parts of Nyx together (`createNyxOs`) and starts them.
 * @module @nyx-os/cli
 */

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { FamilyWorkerOrchestrator, NyxAgentService, type ChatAudience } from '@nyx-os/agent'
import { NyxAuthService, type SignInEvent } from '@nyx-os/auth'
import { NyxChannelsService, createDefaultChannelBus, type ChannelAccessStatus, type PluggableChannelBus } from '@nyx-os/channels'
import { NyxForgeService, type ActionDraftRecord } from '@nyx-os/forge'
import { NyxGoalsService } from '@nyx-os/goals'
import { CODING_AGENTS, COMPUTER_LIMITS, COMPUTER_PATH, COMPUTER_PROTOCOL, ConnectedComputers, ServerDesktop, MAIL_WAYS, PAGE_READERS, PAYMENT_WAYS, SEARCH_MAKERS, VOICE_MAKERS, geminiVoice } from '@nyx-os/adapters'
import { NyxCodingService } from '@nyx-os/coding'
import { LocalCompanionController, NyxComputerService } from '@nyx-os/computer'
import {
  AbilityRegistry,
  CredentialsVault,
  NyxHttpServer,
  NyxKernel,
  SettingsStore,
  SystemPromptRegistry,
  ToolRegistry,
  type SlotMaker,
} from '@nyx-os/kernel'
import { NyxLlmService, type LlmAttachment } from '@nyx-os/llm'
import { GitMarkdownMemoryTree, NyxMemoryService } from '@nyx-os/memory'
import { NyxMeshService } from '@nyx-os/mesh'
import { NyxPaymentsService } from '@nyx-os/payments'
import { NyxPulseService, type QuietHoursWindow } from '@nyx-os/pulse'
import { NyxRouterService } from '@nyx-os/router'
import { CODING_SLOT, MAIL_SLOT, MODELS_SLOT, READER_SLOT, SEARCH_SLOT, type ModelHost, type ModelHosts, type Recording } from '@nyx-os/slots'
import { NyxVoiceService } from '@nyx-os/voice'
import { openWorkspace, type Workspace } from '@nyx-os/workspace'
import { NyxSentinelService, readPolicy, type PendingImApproval } from '@nyx-os/sentinel'
import { NyxWebService } from '@nyx-os/web'

import { holdHome, tidyRestores } from './backup.ts'
import { BackupKeeper } from './backup-keeper.ts'
import { createGoalWorker } from './goal-work.ts'

export { exportSovereignBackup, importSovereignBackup } from './backup.ts'
export const NYX_OS_VERSION = '4.1.0'

export interface NyxOsBootOptions {
  readonly homeDir?: string
  readonly workspaceRoot?: string
  /** Instead of the folder, or the container that the environment names. */
  readonly workspace?: Workspace
  readonly host?: string
  readonly port?: number
  readonly authToken?: string
  readonly env?: NodeJS.ProcessEnv
  readonly enableTelegramPolling?: boolean
  readonly enableDiscordGateway?: boolean
  readonly enableFeishuWs?: boolean
  readonly sentinelBlockOnAsk?: boolean
  readonly watchdogIntervalMs?: number
  readonly schedulerIntervalMs?: number
  /** How often she looks whether a backup is due. Default: as often as for plans, and never without a server. */
  readonly backupIntervalMs?: number
  /** How often she looks whether a goal can go on. Default: never. */
  readonly goalsEveryMs?: number
  /** Work factor of the password hash. Only tests lower it. */
  readonly scryptCost?: number
}

export interface NyxOsInstance {
  readonly homeDir: string
  readonly backups: BackupKeeper
  readonly kernel: NyxKernel
  readonly http: NyxHttpServer
  readonly auth: NyxAuthService
  readonly vault: CredentialsVault
  readonly prompts: SystemPromptRegistry
  readonly tools: ToolRegistry
  readonly abilities: AbilityRegistry
  readonly llm: NyxLlmService
  readonly memory: NyxMemoryService
  readonly sentinel: NyxSentinelService
  readonly workspace: Workspace
  readonly pulse: NyxPulseService
  readonly mesh: NyxMeshService
  readonly router: NyxRouterService
  readonly goals: NyxGoalsService
  readonly coding: NyxCodingService
  readonly payments: NyxPaymentsService
  readonly computer: NyxComputerService
  readonly voice: NyxVoiceService
  readonly forge: NyxForgeService
  readonly channels: NyxChannelsService
  readonly agent: NyxAgentService
  readonly web: NyxWebService
  readonly workers: FamilyWorkerOrchestrator
  readonly memoryTree: GitMarkdownMemoryTree
  readonly channelBus: PluggableChannelBus
  readonly companion: LocalCompanionController
  listen(): Promise<void>
  shutdown(): Promise<void>
}

/**
 * The conversation for a chat, and who can read it. Rooms get their own session ids, so a room never continues
 * a private conversation.
 */
function chatPlace(isPrivate: boolean, app: string, place: string): { sessionId: string, audience: ChatAudience, durable: boolean } {
  return isPrivate
    ? { sessionId: `${app}:${place}`, audience: 'private', durable: true }
    : { sessionId: `room:${app}:${place}`, audience: 'shared', durable: false }
}

/** Telegram gives groups a negative id. A private chat has the id of its user. */
function telegramSessionId(chatId: string): string {
  return chatPlace(!chatId.startsWith('-'), 'tg', chatId).sessionId
}

export async function createNyxOs(options: NyxOsBootOptions = {}): Promise<NyxOsInstance> {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? env.NYX_HOME ?? env.SOVEREIGN_HOME ?? join(homedir(), '.nyx-os')
  const dbDir = join(homeDir, 'state')
  const host = options.host ?? env.NYX_HOST ?? '127.0.0.1'
  const port = options.port ?? Number(env.NYX_PORT ?? env.SOVEREIGN_PORT ?? '3080')
  const authToken = options.authToken ?? env.NYX_AUTH_TOKEN ?? env.SOVEREIGN_AUTH_TOKEN

  // Her workspace is where she may change files without asking, so it should never hold her own program.
  const workspaceRoot = resolvePath(options.workspaceRoot ?? env.NYX_WORKSPACE ?? process.cwd())
  // On a server with Docker it is a container of its own. Then nothing of hers ever runs in here, also when that one is away.
  const door = env.NYX_WORKSPACE_DOOR?.trim()
  if (!door) mkdirSync(workspaceRoot, { recursive: true })
  const workspace = options.workspace ?? openWorkspace({ root: workspaceRoot, ...(door ? { door: resolvePath(door) } : {}) })

  tidyRestores(homeDir)
  const kernel = new NyxKernel()
  const vault = new CredentialsVault({ homeDir, env })
  const resolvedAuthToken = authToken ?? vault.resolve('NYX_AUTH_TOKEN') ?? vault.resolve('SOVEREIGN_AUTH_TOKEN')
  const prompts = new SystemPromptRegistry()
  const tools = new ToolRegistry(kernel)
  const http = new NyxHttpServer({
    host,
    port,
    ...(resolvedAuthToken === undefined ? {} : { authToken: resolvedAuthToken }),
    trustProxy: /^(?:1|true|yes|on)$/i.test(vault.resolve('NYX_TRUST_PROXY')?.trim() ?? ''),
  })

  const settings = new SettingsStore(join(homeDir, 'settings.json'))
  kernel.provide('vault', vault)
  kernel.provide('settings', settings)
  kernel.provide('prompts', prompts)
  kernel.provide('tools', tools)
  const abilities = new AbilityRegistry(settings, kernel)
  kernel.provide('abilities', abilities)
  kernel.provide('http', http)

  const auth = await kernel.mount(new NyxAuthService({
    dbPath: join(dbDir, 'auth.sqlite'),
    ...(options.scryptCost === undefined ? {} : { scryptCost: options.scryptCost }),
  }))

  // Daily budget cap is strictly opt-in (0 / unset means unlimited).
  const rawBudget = settings.get('dailyLimitUsd') ?? vault.resolve('SOVEREIGN_DAILY_BUDGET_USD')
  const dailyBudgetUsd = rawBudget !== undefined && rawBudget !== '' ? Number(rawBudget) : Number.POSITIVE_INFINITY
  const agentName = vault.resolve('SOVEREIGN_AGENT_NAME')
  const ownerTitle = vault.resolve('SOVEREIGN_OWNER_TITLE')

  const llm = await kernel.mount(new NyxLlmService())
  const memory = await kernel.mount(new NyxMemoryService({
    path: join(dbDir, 'memory.sqlite'),
    initialPersona: {
      ...(agentName === undefined ? {} : { agentName }),
      ...(ownerTitle === undefined ? {} : { ownerTitle }),
    },
  }))
  const sentinel = await kernel.mount(new NyxSentinelService({
    auditDbPath: join(dbDir, 'sentinel-audit.sqlite'),
    approvalsDbPath: join(dbDir, 'approvals.sqlite'),
    blockOnAsk: options.sentinelBlockOnAsk ?? true,
    policy: () => readPolicy(settings, workspace.isSeparate()),
    workspace,
  }))
  const webhookUrl = vault.resolve('SOVEREIGN_PUSH_WEBHOOK_URL')
  const webhookSecret = vault.resolve('SOVEREIGN_PUSH_WEBHOOK_SECRET')
  const pulse = await kernel.mount(new NyxPulseService({
    ...(webhookUrl === undefined ? {} : { webhookUrl }),
    ...(webhookSecret === undefined ? {} : { webhookSecret }),
    watchdogIntervalMs: options.watchdogIntervalMs ?? 300_000,
  }))
  // Hours that the owner chose, or the usual ones on the owner's own clock.
  const quietHours = settings.get('quietHours') ?? { ...pulse.quietHours, timeZone: settings.get('timeZone') ?? pulse.quietHours.timeZone }
  try {
    pulse.setQuietHours(quietHours as QuietHoursWindow)
  } catch {
    // A setting that makes no sense leaves the usual hours in place.
  }
  const mesh = await kernel.mount(new NyxMeshService({
    dbPath: join(dbDir, 'mesh.sqlite'),
  }))
  const router = await kernel.mount(new NyxRouterService({
    dbPath: join(dbDir, 'router.sqlite'),
    dailyBudgetUsd: Number.isFinite(dailyBudgetUsd) ? dailyBudgetUsd : 10,
  }))
  const goals = await kernel.mount(new NyxGoalsService({
    dbPath: join(dbDir, 'goals.sqlite'),
    oldProjectsPath: join(dbDir, 'missions.sqlite'),
    everyMs: options.goalsEveryMs ?? 0,
  }))
  const forge = await kernel.mount(new NyxForgeService({
    dbPath: join(dbDir, 'forge.sqlite'),
    workspace,
  }))
  const emailFrom = vault.resolve('EMAIL_FROM_ADDRESS')
  const emailTo = vault.resolve('EMAIL_DEFAULT_TO')
  const discordCh = vault.resolve('DISCORD_CHANNEL_ID')
  const slackCh = vault.resolve('SLACK_CHANNEL')
  const channels = await kernel.mount(new NyxChannelsService({
    dbPath: join(dbDir, 'channels.sqlite'),
    enableTelegramPolling: options.enableTelegramPolling ?? true,
    enableDiscordGateway: options.enableDiscordGateway ?? options.enableTelegramPolling ?? true,
    enableFeishuWs: options.enableFeishuWs ?? options.enableTelegramPolling ?? true,
    ...(discordCh === undefined ? {} : { discordDefaultChannelId: discordCh }),
    ...(slackCh === undefined ? {} : { slackDefaultChannel: slackCh }),
    ...(emailFrom === undefined ? {} : { emailFromAddress: emailFrom }),
    ...(emailTo === undefined ? {} : { emailDefaultTo: emailTo }),
  }))
  const browserDoor = env.NYX_BROWSER_DOOR ?? ''
  const agent = await kernel.mount(new NyxAgentService({
    dbPath: join(dbDir, 'agent.sqlite'),
    workspace,
    skillsDir: join(homeDir, 'skills'),
    artifactsDir: join(homeDir, 'artifacts'),
    ...(browserDoor === '' ? {} : { browser: { door: browserDoor } }),
    // Not in the backups, because she keeps them for a month at most.
    receivedDir: join(homeDir, 'received'),
    schedulerIntervalMs: options.schedulerIntervalMs ?? 30_000,
  }))
  const coding = await kernel.mount(new NyxCodingService({ dbPath: join(dbDir, 'coding.sqlite'), workspace }))
  const payments = await kernel.mount(new NyxPaymentsService({ dbPath: join(dbDir, 'payments.sqlite') }))
  const voice = await kernel.mount(new NyxVoiceService())
  const computer = await kernel.mount(new NyxComputerService())
  const workers = new FamilyWorkerOrchestrator()
  const memoryTree = new GitMarkdownMemoryTree(join(homeDir, 'memory-tree'))
  const channelBus = createDefaultChannelBus({ resolveSecret: name => vault.resolve(name) })
  const companion = new LocalCompanionController('local-companion', process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux')
  kernel.provide('workers', workers)
  kernel.provide('memoryTree', memoryTree)
  kernel.provide('channelBus', channelBus)
  kernel.provide('companion', companion)
  const web = await kernel.mount(new NyxWebService({}))

  // What fills the slots. Everything before this line works without knowing any of them.
  const fill = (slotId: string, makers: readonly SlotMaker[]): void => { for (const maker of makers) abilities.slot(slotId)?.fill(maker) }
  fill(SEARCH_SLOT, SEARCH_MAKERS)
  fill(READER_SLOT, PAGE_READERS)
  fill(MAIL_SLOT, MAIL_WAYS)
  fill(CODING_SLOT, CODING_AGENTS)
  for (const way of PAYMENT_WAYS) payments.connect(way)
  // The owner's computers open a line to here, each with its own key.
  const computers = new ConnectedComputers((target) => { mesh.saw(target); kernel.emit('computer:changed', { target }) })
  http.registerSocket({
    path: COMPUTER_PATH, protocol: COMPUTER_PROTOCOL, limits: { maxBytes: COMPUTER_LIMITS.fromComputerBytes, perSecond: COMPUTER_LIMITS.perSecond },
    signIn: req => mesh.computerBehind(req.headers),
    open: (line, who) => computers.take(line, who),
  })
  kernel.on<{ id: string }>('mesh:removed', ({ id }) => { computers.drop(id) })
  kernel.on<{ sessionId: string }>('computer:stopped', ({ sessionId }) => { agent.abortSession(sessionId) })
  // The desktop in a container beside her, when the owner turned it on there.
  const desktopDoor = env.NYX_DESKTOP_DOOR ?? ''
  const serverDesktop = desktopDoor === '' ? undefined : new ServerDesktop(desktopDoor, computers)
  if (serverDesktop !== undefined) kernel.provide('serverDesktop', serverDesktop)
  computer.connect(computers)
  const writeDown = async ({ mimeType, bytes }: Recording, signal: AbortSignal): Promise<string> => (await llm.complete({
    route: 'google/gemini-3.8-flash', purpose: 'auxiliary', signal,
    messages: [{ role: 'user', content: 'Transcribe this audio verbatim. Output only the spoken words.', attachments: [{ kind: 'audio', mimeType, dataBase64: bytes.toString('base64') }] }],
  })).text
  for (const maker of [...VOICE_MAKERS, geminiVoice(writeDown)]) voice.connect(maker)
  abilities.keepWhatWasUsed(names => sentinel.hasRun(names))
  if (settings.wasBroken) void pulse.notify({ title: 'Your settings were damaged', body: 'The file with them could not be read, so all of them are back at the start. Look at Permissions and What she can do under Settings. The old file is still there, as settings.json.broken.', urgency: 'high', source: 'settings' }).catch(() => undefined)

  // Local PC GPU hosting has been retired; use cloud or user-configured OpenAI-compatible endpoints.
  const modelHost = (): ModelHost | undefined => abilities.isOn('own-models') ? abilities.slot<ModelHosts>(MODELS_SLOT)?.ready.flatMap(maker => maker.hosts())[0] : undefined
  const modelHostKey = (): string => vault.resolve('SOVEREIGN_PC_LLM_API_KEY') ?? 'local-pc'

  // Searching her memory by meaning takes a small model too: the one at home, or OpenAI's. Without either she searches by words.
  memory.setDenseEmbedder(async (text) => {
    const host = modelHost()
    const openaiKey = vault.resolve('OPENAI_API_KEY')
    if (host === undefined && openaiKey === undefined) return undefined
    const way = host === undefined
      ? { baseUrl: vault.resolve('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1', model: 'text-embedding-3-small', key: openaiKey }
      : { baseUrl: host.baseUrl, model: vault.resolve('SOVEREIGN_PC_EMBED_MODEL') ?? 'nomic-embed-text', key: modelHostKey() }
    try {
      const res = await fetch(`${way.baseUrl.replace(/\/+$/, '')}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(way.key ? { authorization: `Bearer ${way.key}` } : {}) },
        body: JSON.stringify({ model: way.model, input: text.slice(0, 4000) }),
        signal: AbortSignal.timeout(4000),
      })
      if (!res.ok) return undefined
      const data = await res.json() as { data?: { embedding?: number[] }[] }
      const arr = data.data?.[0]?.embedding
      return Array.isArray(arr) && arr.length > 0 ? new Float32Array(arr) : undefined
    } catch {
      return undefined
    }
  })

  // What she noted after mistakes in earlier versions stands with everything else that she learned now.
  if (settings.get('lessonsMoved') !== true) {
    for (const { id, rule, wentWrong, fits } of goals.oldLessons()) {
      if (sentinel.isFromOutside(id)) continue
      try { memory.learned.keep({ rule, from: 'mistake', quote: wentWrong, fits }) } catch { /* It holds something that she may not keep. */ }
    }
    settings.set('lessonsMoved', true)
  }

  goals.setWorker(createGoalWorker(agent, sentinel, router))

  // Wire Telegram multimodal voice/photo + streaming editMessageText + /stop + Sentinel & Draft inline buttons.
  channels.setTelegramHooks({
    onApprovalDecision: (code, action, actor) => sentinel.decidePending(code, action, actor),
    onDraftDecision: async (draftId, decision, actor) => {
      const updated = await forge.decideDraft({ id: draftId, decision, actor })
      return updated.status === 'executed' || updated.status === 'approved' || updated.status === 'rejected'
    },
    onStopSession: chatId => agent.abortSession(telegramSessionId(chatId)),
    onCommand: async ({ chatId, isPrivate, command }) => {
      if (command === 'new') {
        agent.deleteSession(telegramSessionId(chatId))
        return 'Started a fresh Telegram session with Nyx.'
      }
      if (!isPrivate) return 'Commands here: /new, /stop. The others work in our private chat.'
      if (command === 'status') {
        const h = pulse.health()
        const d = router.dailySummary()
        return `Nyx OS v${NYX_OS_VERSION}\nRAM: ${h.memoryUsedPercent}% | Load/core: ${h.loadPerCore}\nSpend: $${d.totalCostUsd.toFixed(4)} / $${d.dailyBudgetUsd.toFixed(2)}\nTools: ${tools.list().length}`
      }
      if (command === 'fleet') {
        const f = router.fleetStatus()
        const gpu = f.pcGpuNodes.length > 0
          ? f.pcGpuNodes.map(n => `${n.nodeId} (${n.models.join(', ')})`).join('; ')
          : 'asleep'
        return `AI model: ${router.resolveRolePlan('coordinator').primaryRoute}\n${f.cooldowns.length === 0 ? 'Nothing is resting.' : `Resting after too many requests: ${f.cooldowns.map(item => item.providerOrRoute).join(', ')}`}\nPC GPU: ${gpu}`
      }
      return 'Commands: /status, /fleet, /new, /stop, /approve <code>, /trust <code>, /deny <code>'
    },
    onMessage: async ({ chatId, userId, isPrivate, text, media, onProgressDelta }) => {
      const attachments: LlmAttachment[] = []
      let effectiveText = text
      for (const item of media) {
        if (item.kind === 'audio') {
          const { words, why, mayGoOn } = await voice.take({ bytes: Buffer.from(item.dataBase64, 'base64'), mimeType: item.mimeType })
          if (words !== '') effectiveText = `${effectiveText}\n[Voice]: ${words}`.trim()
          // The owner's own speech program is the only one that gets their voice. The provider of the model isn't.
          else if (!mayGoOn) effectiveText = `${effectiveText}\n[A voice message that couldn't be turned into words. ${why}]`.trim()
          if (mayGoOn) attachments.push({ kind: 'audio', mimeType: item.mimeType, dataBase64: item.dataBase64, ...(words === '' ? {} : { transcript: words }) })
        } else if (item.kind === 'image') {
          attachments.push({ kind: 'image', mimeType: item.mimeType, dataBase64: item.dataBase64 })
        } else {
          attachments.push({
            kind: 'document',
            mimeType: item.mimeType,
            dataBase64: item.dataBase64,
            ...(item.filename === undefined ? {} : { filename: item.filename }),
          })
        }
      }
      let streamed = ''
      const res = await agent.chat({
        sessionId: telegramSessionId(chatId),
        audience: isPrivate ? 'private' : 'shared',
        durable: isPrivate,
        message: effectiveText,
        ...(attachments.length > 0 ? { attachments } : {}),
        actor: `telegram:${userId}`,
        onEvent: (ev) => {
          if (ev.type === 'text-delta' && onProgressDelta !== undefined) {
            streamed += ev.delta
            void onProgressDelta(streamed).catch(() => undefined)
          }
        },
      })
      return res.text
    },
  })

  // Wire WhatsApp, Slack Events, and reactive webhook auto-wake into the autonomous agent.
  channels.setWhatsAppHook(async (msg) => {
    const res = await agent.chat({
      sessionId: `wa:${msg.from}`,
      durable: true,
      message: msg.text,
      actor: `whatsapp:${msg.from}`,
    })
    return res.text
  })
  channels.setSlackHook(async (ev) => {
    const res = await agent.chat({
      ...chatPlace(ev.isDm, 'slack', ev.isDm && !ev.inThread ? ev.channel : `${ev.channel}:${ev.threadTs}`),
      message: ev.text,
      actor: `slack:${ev.user}`,
    })
    return res.text
  })
  channels.setFeishuHook(async (msg) => {
    const res = await agent.chat({
      ...chatPlace(msg.isDm, 'feishu', msg.chatId || msg.senderId),
      message: msg.text,
      actor: `feishu:${msg.senderId}`,
    })
    return res.text
  })
  channels.setDiscordHook(async (msg) => {
    const res = await agent.chat({
      ...chatPlace(msg.isDm, 'discord', msg.channelId),
      message: msg.content,
      actor: `discord:${msg.authorId}`,
    })
    return res.text
  })
  channels.setReactiveEventHook(async (ev) => {
    await agent.chat({
      sessionId: `event:${ev.source}:${Date.now()}`,
      audience: 'event',
      role: 'heartbeat-daemon',
      message: `[Reactive Webhook ${ev.source} · ${ev.urgency}] ${ev.title}\n${ev.body}`,
      actor: `webhook:${ev.source}`,
      maxSteps: 6,
    })
  })
  const offApproval = kernel.on<PendingImApproval>('sentinel:approval-requested', (approval) => {
    void channels.telegram?.sendApprovalRequest(approval)
  })
  const offResumed = kernel.on<{ sessionId: string, actor: string, title: string, text: string }>('agent:resumed-answer', ({ sessionId, actor, title, text }) => {
    // The app hears about its own answers by itself.
    if (text.trim().length === 0 || actor.startsWith('web-')) return
    const telegramChat = /^tg:(\d+)$/.exec(sessionId)?.[1]
    if (telegramChat !== undefined && channels.telegram !== undefined) {
      void channels.telegram.sendMessage(telegramChat, text).catch(() => undefined)
    } else {
      void pulse.notify({ title: `Finished: ${title.slice(0, 80)}`, body: text.slice(0, 600), urgency: 'normal', source: 'resumed' }).catch(() => undefined)
    }
  })
  const offAuth = kernel.on<SignInEvent>('auth:event', (event) => {
    const notice = describeSignIn(event)
    void pulse.notify({ ...notice, urgency: 'high', source: 'sign-in' }).catch(() => undefined)
  })
  const offDraft = kernel.on<ActionDraftRecord>('forge:draft-staged', (draft) => {
    void channels.telegram?.sendDraftApprovalRequest(draft)
  })

  const backups = new BackupKeeper({
    homeDir, workspace: workspace.address, http, auth, settings, timeZone: () => agent.ownerTimeZone(),
    intervalMs: options.backupIntervalMs ?? (options.schedulerIntervalMs === 0 ? 0 : 600_000),
    tell: (problem) => { void pulse.notify({ title: 'No backup last night', body: problem, urgency: 'high', source: 'backup' }).catch(() => undefined) },
  })

  let release: (() => void) | undefined
  return {
    homeDir,
    kernel,
    backups,
    http,
    auth,
    vault,
    prompts,
    tools,
    abilities,
    llm,
    memory,
    sentinel,
    workspace,
    pulse,
    mesh,
    router,
    goals,
    coding,
    payments,
    computer,
    voice,
    forge,
    channels,
    agent,
    web,
    workers,
    memoryTree,
    channelBus,
    companion,
    listen: async () => {
      // Nobody may put a backup in place under her feet. Where a disk knows no locks, she goes on without.
      try { release = holdHome(homeDir) } catch { release = () => undefined }
      if (release === undefined) throw new Error(`She is running already with ${homeDir}, or a backup is being brought back there.`)
      try {
        await http.listen()
      } catch (error) {
        release()
        throw error
      }
      backups.tidy()
      // Only the program that serves the owner goes on with their turns, not `nyx ask` beside it.
      agent.resumeInterruptedRuns()
    },
    shutdown: async () => {
      sentinel.prepareShutdown()
      workers.cancelAllActive('System shutting down')
      offApproval()
      offDraft()
      offAuth()
      offResumed()
      await backups.stop()
      serverDesktop?.close()
      await http.close()
      await kernel.shutdown()
      await workspace.close()
      release?.()
    },
  }
}

/** What to tell the owner about a sign-in. */
function describeSignIn(event: SignInEvent): { title: string, body: string } {
  const place = `${event.device} (${event.ip})`
  const act = 'If that wasn\'t you, remove the device under Settings, Signed-in devices, and change your password.'
  switch (event.kind) {
    case 'signed-in': return { title: 'New device signed in', body: `${place}. ${act}` }
    case 'recovery-code-used': return { title: 'Someone signed in with a recovery code', body: `${place}. ${act}` }
    case 'security-changed': return { title: 'Your sign-in was changed', body: `Changed from ${place}. ${act}` }
    case 'wrong-code': return { title: 'Right password, wrong code', body: `${place} entered your password but not a valid code. If that wasn't you, change your password.` }
  }
}

/** One line per chat app that is connected but listens to nobody, for the start-up log and `nyx doctor`. */
export function describeClosedChannels(access: readonly ChannelAccessStatus[]): string[] {
  return access
    .filter(item => item.connected && item.allowedCount === 0)
    .map(item => `${item.channel} is connected but answers nobody yet. Add your own account id to ${item.setting}.`)
}
