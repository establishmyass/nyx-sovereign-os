/**
 * @nyx-os/cli — Puts all parts of Nyx together (`createNyxOs`) and starts them.
 * @module @nyx-os/cli
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { NyxAgentService, NyxGoalsService } from '@nyx-os/agent'
import { NyxAuthService, type SignInEvent } from '@nyx-os/auth'
import { NyxChannelsService, needsNoWord, sessionIn, wordsAsFile, type ChannelAccessStatus, type ChatMedia } from '@nyx-os/channels'
import { NyxForgeService, type ActionDraftRecord } from '@nyx-os/forge'
import { CODING_AGENTS, COMPUTER_LIMITS, COMPUTER_PATH, COMPUTER_PROTOCOL, ConnectedComputers, ServerDesktop, MAIL_WAYS, PAGE_READERS, PAYMENT_WAYS, SEARCH_MAKERS, VOICE_MAKERS, geminiVoice, legacyGemini } from '@nyx-os/adapters'
import { NyxCodingService } from '@nyx-os/coding'
import { NyxComputerService } from '@nyx-os/computer'
import {
  AbilityRegistry,
  CredentialsVault,
  NyxHttpServer,
  NyxKernel,
  SettingsStore,
  SystemPromptRegistry,
  ToolRegistry,
  publicAddress,
  type SlotMaker,
} from '@nyx-os/kernel'
import { NyxLlmService, type LlmAttachment } from '@nyx-os/llm'
import { NyxMemoryService } from '@nyx-os/memory'
import { NyxMeshService } from '@nyx-os/mesh'
import { NyxPaymentsService } from '@nyx-os/payments'
import { NyxPulseService, type QuietHoursWindow } from '@nyx-os/pulse'
import { NyxRouterService } from '@nyx-os/router'
import { NYX_VERSION, CODING_SLOT, MAIL_SLOT, READER_SLOT, SEARCH_SLOT, type Recording } from '@nyx-os/slots'
import { NyxVoiceService } from '@nyx-os/voice'
import type { Workspace } from '@nyx-os/workspace'
import { NyxSentinelService, readPolicy, type PendingImApproval } from '@nyx-os/sentinel'
import { NyxWebService } from '@nyx-os/web'

import { finishDeviceReset, holdHome, tidyRestores } from './backup.ts'
import { wireSubscriptionCliPlans } from './cli-plans.ts'
import { readDailyLimit } from './daily-limit.ts'
import { BackupKeeper } from './backup-keeper.ts'
import { createGoalWorker } from './goal-work.ts'
import { watchInstallTiming } from './install-timing.ts'
import { chosenMeaning, memoryPlaces } from './her-memory.ts'
import { openHerWorkspace } from './her-workspace.ts'

export { exportSovereignBackup, importSovereignBackup } from './backup.ts'
export const NYX_OS_VERSION = NYX_VERSION

// The preview bundle has its own build ID. It cannot change protocol or release compatibility.
function developerBuild(id?: string): string {
  if (id === undefined) {
    try { id = readFileSync(new URL('../DEVELOPER_BUILD',import.meta.url),'utf8').trim() }
    catch { return 'local' }
  }
  return /^[a-f0-9]{7,40}$/.test(id) ? id : 'local'
}

export interface NyxOsBootOptions {
  readonly homeDir?: string
  readonly workspaceRoot?: string
  /** Instead of the folder, or the container that the environment names. */
  readonly workspace?: Workspace
  /** Build walls around her programs where there is no container for them. The program itself always wants them. */
  readonly walls?: boolean
  readonly host?: string
  readonly port?: number
  /** Opens the API until there is an owner, for a program that starts her inside of itself, such as a test. */
  readonly authToken?: string
  readonly env?: NodeJS.ProcessEnv
  readonly enableTelegramPolling?: boolean
  readonly enableDiscordGateway?: boolean
  readonly enableFeishuWs?: boolean
  readonly enableQq?: boolean
  readonly sentinelBlockOnAsk?: boolean
  readonly watchdogIntervalMs?: number
  readonly schedulerIntervalMs?: number
  /** How often she looks whether a backup is due. Default: as often as for plans, and never without a server. */
  readonly backupIntervalMs?: number
  /** How often she looks whether a goal can go on. Default: never. */
  readonly goalsEveryMs?: number
  /** How often she looks whether a provider should be asked for its models, which happens once a day. Default: never. */
  readonly modelsEveryMs?: number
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
  listen(): Promise<void>
  shutdown(): Promise<void>
}

/** Telegram gives groups a negative id. A private chat has the id of its user. */
function telegramSessionId(chatId: string): string {
  return sessionIn('tg', chatId, !chatId.startsWith('-'))
}

export async function createNyxOs(options: NyxOsBootOptions = {}): Promise<NyxOsInstance> {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? env.NYX_HOME ?? env.SOVEREIGN_HOME ?? join(homedir(), '.nyx-os')
  const dbDir = join(homeDir, 'state')
  const host = options.host ?? env.NYX_HOST ?? '127.0.0.1'
  const port = options.port ?? Number(env.NYX_PORT ?? env.SOVEREIGN_PORT ?? '3080')

  // The workspace is where she may change files without asking, so it should never hold her own program.
  const workspaceRoot = resolvePath(options.workspaceRoot ?? env.NYX_WORKSPACE ?? process.cwd())
  // On a server with Docker it is a container of its own. Then nothing of hers ever runs in here, also when that one is away.
  const door = env.NYX_WORKSPACE_DOOR?.trim()

  tidyRestores(homeDir)
  const kernel = new NyxKernel()
  const vault = new CredentialsVault({ homeDir, env })
  finishDeviceReset(homeDir, vault)
  const prompts = new SystemPromptRegistry()
  const tools = new ToolRegistry(kernel)
  const http = new NyxHttpServer({
    host,
    port,
    ...(options.authToken === undefined ? {} : { authToken: options.authToken }),
    trustProxy: /^(?:1|true|yes|on)$/i.test(vault.resolve('NYX_TRUST_PROXY')?.trim() ?? ''),
  })

  const settings = new SettingsStore(join(homeDir, 'settings.json'))
  const outside = (): string | undefined => publicAddress(settings, vault.resolve('NYX_PUBLIC_URL'))
  const workspace = options.workspace ?? await openHerWorkspace({
    offlineDoor: env.NYX_OFFLINE_DOOR?.trim(),
    root: workspaceRoot, homeDir, settings, walls: options.walls === true, ...(door ? { door: resolvePath(door) } : {}),
    ownHosts: () => { const address = outside(); return address !== undefined && URL.canParse(address) ? [new URL(address).hostname] : [] },
  })
  kernel.provide('workspace', workspace)
  kernel.provide('vault', vault)
  kernel.provide('settings', settings)
  kernel.provide('prompts', prompts)
  kernel.provide('tools', tools)
  const abilities = new AbilityRegistry(settings, kernel)
  kernel.provide('abilities', abilities)
  kernel.provide('http', http)

  const auth = await kernel.mount(new NyxAuthService({
    dbPath: join(dbDir, 'auth.sqlite'),
    publicOrigin: outside,
    ...(env.NYX_CLAIM_DIR ? { claimDirectory: env.NYX_CLAIM_DIR } : {}),
    ...(env.NYX_RELEASE_FILE ? { releaseFile: env.NYX_RELEASE_FILE, releaseVersion: NYX_OS_VERSION } : {}),
    ...(options.scryptCost === undefined ? {} : { scryptCost: options.scryptCost }),
  }))

  const agentName = vault.resolve('SOVEREIGN_AGENT_NAME')
  const ownerTitle = vault.resolve('SOVEREIGN_OWNER_TITLE')

  const llm = await kernel.mount(new NyxLlmService())
  const memory = await kernel.mount(new NyxMemoryService({
    ...memoryPlaces(homeDir),
    meaning: () => chosenMeaning(settings, vault),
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
    homeDir,
    ownHosts: () => {
      const address = outside()
      return [...['127.0.0.1', 'localhost', '[::1]'].map(name => `${name}:${http.port ?? port}`), ...(address !== undefined && URL.canParse(address) ? [new URL(address).host] : [])]
    },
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
    dailyBudgetUsd: readDailyLimit(settings, vault),
    modelsEveryMs: options.modelsEveryMs ?? 0,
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
    enableQq: options.enableQq ?? options.enableTelegramPolling ?? true,
    opensLater: true,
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
  const web = await kernel.mount(new NyxWebService({ developerDb: join(dbDir, 'developer.sqlite'), buildId: developerBuild(env.NYX_BUILD_ID) }))

  // What fills the slots. Everything before this line works without knowing any of them.
  const fill = (slotId: string, makers: readonly SlotMaker[]): void => { for (const maker of makers) abilities.slot(slotId)?.fill(maker) }
  fill(SEARCH_SLOT, SEARCH_MAKERS)
  fill(READER_SLOT, PAGE_READERS)
  fill(MAIL_SLOT, MAIL_WAYS)
  fill(CODING_SLOT, CODING_AGENTS)
  if (vault.resolve(legacyGemini.key.name)?.trim()) fill(CODING_SLOT, [legacyGemini])
  const offCliPlans = wireSubscriptionCliPlans({ kernel, llm, coding, workspace, env })
  for (const way of PAYMENT_WAYS) payments.connect(way)
  // The owner's computers open a line to here, each with its own key.
  const computers = new ConnectedComputers((target) => { mesh.saw(target); kernel.emit('computer:changed', { target }) })
  kernel.provide('developerPeers', computers)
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
    route: llm.geminiTranscriptionRoute(), exactModel: true, purpose: 'transcription', signal,
    messages: [{ role: 'user', content: 'Transcribe this audio verbatim. Output only the spoken words.', attachments: [{ kind: 'audio', mimeType, dataBase64: bytes.toString('base64') }] }],
  })).text
  for (const maker of [...VOICE_MAKERS, geminiVoice(writeDown)]) voice.connect(maker)
  abilities.keepWhatWasUsed(names => sentinel.hasRun(names))
  if (settings.wasBroken) void pulse.notify({ title: 'Your settings were damaged', body: 'The file with them could not be read, so all of them are back at the start. Look at Permissions and Capabilities under Settings. The old file is still there, as settings.json.broken.', urgency: 'high', source: 'settings' }).catch(() => undefined)

  // What she noted after mistakes in earlier versions stands with everything else that she learned now.
  if (settings.get('lessonsMoved') !== true) {
    for (const { id, rule, wentWrong, fits } of goals.oldLessons()) {
      if (sentinel.isFromOutside(id)) continue
      try { memory.learned.keep({ rule, from: 'mistake', quote: wentWrong, fits }) } catch { /* It holds something that she may not keep. */ }
    }
    settings.set('lessonsMoved', true)
  }

  goals.setWorker(createGoalWorker(agent, sentinel, router, forge))

  /** What came with a message, as she can use it. A voice message is written down first. */
  const takeMedia = async (text: string, media: readonly ChatMedia[]): Promise<{ message: string, attachments: LlmAttachment[] }> => {
    const attachments: LlmAttachment[] = []
    let message = text
    for (const { kind, mimeType, dataBase64, filename, isPassedOn } of media) {
      if (kind !== 'audio') {
        attachments.push({ kind, mimeType, dataBase64, ...(filename === undefined ? {} : { filename }) })
        continue
      }
      const { words, why, mayGoOn } = await voice.take({ bytes: Buffer.from(dataBase64, 'base64'), mimeType })
      if (words !== '' && isPassedOn === true) {
        const { kind: _kind, ...file } = wordsAsFile(words)
        attachments.push({ kind: 'document', ...file })
      } else if (words !== '') message = `${message}\n[Voice]: ${words}`.trim()
      // The owner's own speech program is the only one that gets their voice. The provider of the model isn't.
      else if (!mayGoOn) message = `${message}\n[A voice message that couldn't be turned into words. ${why}]`.trim()
      if (mayGoOn) attachments.push({ kind, mimeType, dataBase64, ...(words === '' ? {} : { transcript: words }) })
    }
    return { message, attachments }
  }

  /**
   * What to say to a message that she had before a restart already. In the owner's own chat its run goes on, and the answer
   * comes by itself. In a room nothing goes on, so whoever wrote there hears that. And when the restart came after her
   * answer and before the chat app had it, it goes out now, once for all messages that it answers.
   */
  const startedAt = Date.now()
  const toldAgain = new Set<number>()
  const saidBefore = (key: string, isPrivate: boolean): string | undefined => {
    // It may have taken a while to get the words out of a voice.
    if (agent.isStopping) throw new Error('Nyx is shutting down.')
    const { run, answer } = agent.earlierRun(key) ?? {}
    if (run === undefined) return undefined
    // This one went on after the start. It brings its end by itself, and may have done that already.
    if (isPrivate && run.updatedAt >= startedAt) return ''
    if (answer !== undefined) {
      if (toldAgain.has(answer.id)) return ''
      toldAgain.add(answer.id)
      return answer.content
    }
    if (run.status === 'failed' || (!isPrivate && run.status !== 'stopped')) throw new Error(run.error || 'Nyx restarted before this was finished.')
    return ''
  }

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
        return `Nyx OS v${NYX_OS_VERSION}\nRAM: ${h.memoryUsedPercent}% | Load/core: ${h.loadPerCore}\nSpend: $${d.totalCostUsd.toFixed(4)}${d.dailyBudgetUsd > 0 ? ` / $${d.dailyBudgetUsd.toFixed(2)}` : ''}\nTools: ${tools.list().length}`
      }
      if (command === 'fleet') {
        const f = router.fleetStatus()
        return `AI model: ${router.resolveRolePlan('coordinator').primaryRoute}\n${f.cooldowns.length === 0 ? 'Nothing is resting.' : `Resting after too many requests: ${f.cooldowns.map(item => item.providerOrRoute).join(', ')}`}`
      }
      return `Commands: /status, /fleet, /new, /stop${channels.telegramDecides.questions ? ', /approve <code>, /trust <code>, /deny <code>' : ''}`
    },
    onMessage: async ({ chatId, userId, isPrivate, text, media, key, onProgressDelta }) => {
      const { message, attachments } = await takeMedia(text, media)
      const before = saidBefore(key, isPrivate)
      if (before !== undefined) return before
      let streamed = ''
      const res = await agent.chat({
        sessionId: telegramSessionId(chatId),
        audience: isPrivate ? 'private' : 'shared',
        durable: isPrivate,
        message,
        ...(attachments.length > 0 ? { attachments } : {}),
        actor: `telegram:${userId}`,
        clientKey: key,
        onEvent: (ev) => {
          if (ev.type === 'text-delta' && onProgressDelta !== undefined) {
            streamed += ev.delta
            void onProgressDelta(streamed).catch(() => undefined)
          }
        },
      })
      return res.leftToTell ?? res.text
    },
  })

  // Every other chat app: Discord, Slack, WhatsApp, Feishu, QQ and SMS.
  channels.setChatHook(async ({ channel, messageId, sessionId, senderIds, isPrivate, text, media }) => {
    const { message, attachments } = await takeMedia(text, media)
    const key = `${channel}:${messageId}`
    const before = messageId === '' ? undefined : saidBefore(key, isPrivate)
    if (before !== undefined) return before
    const res = await agent.chat({
      sessionId, audience: isPrivate ? 'private' : 'shared', durable: isPrivate, message,
      ...(attachments.length > 0 ? { attachments } : {}),
      actor: `${channel}:${senderIds[0] ?? ''}`,
      ...(messageId === '' ? {} : { clientKey: key }),
    })
    return res.leftToTell ?? res.text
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
    void channels.telegram?.sendApprovalRequest(approval).catch(() => undefined)
    void channels.tellWaiting(approval.sessionId, `I need your yes before I go on. ${approval.reason}`).catch(() => undefined)
  })
  const offResumed = kernel.on<{ sessionId: string, actor: string, title: string, text: string }>('agent:resumed-answer', ({ sessionId, actor, title, text }) => {
    // The app hears about its own answers by itself.
    if (text.trim().length === 0 || actor.startsWith('web-')) return
    void channels.sayIn(sessionId, text).then((isSaid) => {
      if (!isSaid) return pulse.notify({ title: `Finished: ${title.slice(0, 80)}`, body: text.slice(0, 600), urgency: 'normal', source: 'resumed' })
    }).catch(() => undefined)
  })
  // A chat app shows no run that failed, so whoever wrote there has to hear it.
  const offGivenUp = kernel.on<{ sessionId: string, error: string }>('agent:resumed-failure', ({ sessionId, error }) => {
    if (!needsNoWord(error, true)) void channels.sayIn(sessionId, `I couldn't finish this. ${error.slice(0, 300)}`).catch(() => undefined)
  })
  const offAuth = kernel.on<SignInEvent>('auth:event', (event) => {
    const notice = describeSignIn(event)
    void pulse.notify({ ...notice, urgency: 'high', source: 'sign-in' }).catch(() => undefined)
  })
  const offDraft = kernel.on<ActionDraftRecord & { readonly sessionId?: string }>('forge:draft-staged', (draft) => {
    void channels.telegram?.sendDraftApprovalRequest(draft).catch(() => undefined)
    void channels.tellWaiting(draft.sessionId ?? '', 'I prepared something, and it waits for your yes.').catch(() => undefined)
  })

  const offPlugin = kernel.on<{ label: string }>('forge:plugin-changed', ({ label }) => {
    void pulse.notify({ title: `${label} changed its tools`, body: 'I go on with the ones that you know. Look at the new ones under Connections, Plugins, and accept them there if they are fine.', urgency: 'normal', source: 'plugins' }).catch(() => undefined)
  })

  let offTiming: (() => void) | undefined
  const backups = new BackupKeeper({
    // Behind walls it is mostly a folder of the owner, and those they keep themselves. One beside her memory goes along, and comes through the door like from a container.
    homeDir, workspace: workspace.describe().kind === 'container' || workspace.root === join(homeDir, 'workspace') ? workspace.address : { root: workspace.root }, http, auth, settings, timeZone: () => agent.ownerTimeZone(),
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
    listen: async () => {
      // A home with an unreadable or unsafe lock cannot safely serve during restore.
      const unlock = holdHome(homeDir)
      if (unlock === undefined) throw new Error(`Nyx is already running with ${homeDir}, or a backup is being brought back there.`)
      release = unlock
      try {
        await http.listen()
      } catch (error) {
        release()
        throw error
      }
      offTiming = watchInstallTiming(kernel, homeDir)
      backups.tidy()
      // Only the program that serves the owner goes on with their turns, not `nyx ask` beside it.
      agent.resumeInterruptedRuns()
      // What waited at the chat apps meanwhile comes after that.
      channels.open()
    },
    shutdown: async () => {
      sentinel.prepareShutdown()
      offApproval()
      offDraft()
      offPlugin()
      offAuth()
      offTiming?.()
      offResumed()
      offGivenUp()
      offCliPlans()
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
