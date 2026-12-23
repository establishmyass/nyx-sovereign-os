/**
 * @nyx-os/cli — Unified bootstrapper (`createNyxOs`) mounting the 100% pure
 * 15-package Nyx OS v1.0 sovereign micro-kernel and all 65 native weapons.
 * @module @nyx-os/cli
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { NyxAgentService } from '@nyx-os/agent'
import { NyxChannelsService } from '@nyx-os/channels'
import { NyxCortexService } from '@nyx-os/cortex'
import { NyxForgeService } from '@nyx-os/forge'
import {
  CredentialsVault,
  NyxHttpServer,
  NyxKernel,
  SystemPromptRegistry,
  ToolRegistry,
} from '@nyx-os/kernel'
import { NyxLlmService } from '@nyx-os/llm'
import { NyxMemoryService, type PersonaArchetype } from '@nyx-os/memory'
import { NyxMeshService } from '@nyx-os/mesh'
import { NyxMissionsService } from '@nyx-os/missions'
import { NyxPulseService } from '@nyx-os/pulse'
import { NyxRouterService, type SubscriptionPlanId } from '@nyx-os/router'
import { NyxSentinelService, type PendingImApproval } from '@nyx-os/sentinel'
import { NyxSkydiveService } from '@nyx-os/skydive'
import { NyxWebService } from '@nyx-os/web'

export const NYX_OS_VERSION = '1.0.0'

export interface NyxOsBootOptions {
  readonly homeDir?: string
  readonly workspaceRoot?: string
  readonly host?: string
  readonly port?: number
  readonly authToken?: string
  readonly env?: NodeJS.ProcessEnv
  readonly enableTelegramPolling?: boolean
  readonly watchdogIntervalMs?: number
  readonly schedulerIntervalMs?: number
  readonly dreamIntervalMs?: number
}

export interface NyxOsInstance {
  readonly homeDir: string
  readonly kernel: NyxKernel
  readonly http: NyxHttpServer
  readonly vault: CredentialsVault
  readonly prompts: SystemPromptRegistry
  readonly tools: ToolRegistry
  readonly llm: NyxLlmService
  readonly memory: NyxMemoryService
  readonly sentinel: NyxSentinelService
  readonly pulse: NyxPulseService
  readonly mesh: NyxMeshService
  readonly router: NyxRouterService
  readonly missions: NyxMissionsService
  readonly forge: NyxForgeService
  readonly channels: NyxChannelsService
  readonly skydive: NyxSkydiveService
  readonly cortex: NyxCortexService
  readonly agent: NyxAgentService
  readonly web: NyxWebService
  listen(): Promise<void>
  shutdown(): Promise<void>
}

const VALID_SUBS = new Set<SubscriptionPlanId>(['claude-max', 'chatgpt-pro', 'gemini-ultra', 'x-premium'])

function parseSubscriptions(raw: string | undefined): SubscriptionPlanId[] {
  if (raw === undefined || raw.trim().length === 0) {
    return ['claude-max', 'chatgpt-pro', 'gemini-ultra', 'x-premium']
  }
  return raw
    .split(',')
    .map(s => s.trim().toLowerCase() as SubscriptionPlanId)
    .filter(s => VALID_SUBS.has(s))
}

export async function createNyxOs(options: NyxOsBootOptions = {}): Promise<NyxOsInstance> {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? env.NYX_HOME ?? env.SOVEREIGN_HOME ?? join(homedir(), '.nyx-os')
  const dbDir = join(homeDir, 'state')
  const host = options.host ?? env.NYX_HOST ?? '127.0.0.1'
  const port = options.port ?? Number(env.NYX_PORT ?? env.SOVEREIGN_PORT ?? '3080')
  const authToken = options.authToken ?? env.NYX_AUTH_TOKEN ?? env.SOVEREIGN_AUTH_TOKEN

  const kernel = new NyxKernel()
  const vault = new CredentialsVault({ homeDir, env })
  const prompts = new SystemPromptRegistry()
  const tools = new ToolRegistry(kernel)
  const http = new NyxHttpServer({
    host,
    port,
    ...(authToken === undefined ? {} : { authToken }),
  })

  kernel.provide('vault', vault)
  kernel.provide('prompts', prompts)
  kernel.provide('tools', tools)
  kernel.provide('http', http)

  const dailyBudgetUsd = Number(vault.resolve('SOVEREIGN_DAILY_BUDGET_USD') ?? '10')
  const subscriptions = parseSubscriptions(vault.resolve('SOVEREIGN_SUBSCRIPTIONS'))
  const agentName = vault.resolve('SOVEREIGN_AGENT_NAME') ?? 'Nyx'
  const ownerTitle = vault.resolve('SOVEREIGN_OWNER_TITLE') ?? '亲爱的'
  const archetype = (vault.resolve('SOVEREIGN_PERSONA_ARCHETYPE') ?? 'hacker-girlfriend') as PersonaArchetype

  const llm = await kernel.mount(new NyxLlmService())
  const memory = await kernel.mount(new NyxMemoryService({
    path: join(dbDir, 'memory.sqlite'),
    initialPersona: { agentName, ownerTitle, archetype },
  }))
  const sentinel = await kernel.mount(new NyxSentinelService({
    auditDbPath: join(dbDir, 'sentinel-audit.sqlite'),
  }))
  const webhookUrl = vault.resolve('SOVEREIGN_PUSH_WEBHOOK_URL')
  const webhookSecret = vault.resolve('SOVEREIGN_PUSH_WEBHOOK_SECRET')
  const pulse = await kernel.mount(new NyxPulseService({
    ...(webhookUrl === undefined ? {} : { webhookUrl }),
    ...(webhookSecret === undefined ? {} : { webhookSecret }),
    watchdogIntervalMs: options.watchdogIntervalMs ?? 300_000,
  }))
  const mesh = await kernel.mount(new NyxMeshService({
    dbPath: join(dbDir, 'mesh.sqlite'),
    a2aPublicCard: true,
  }))
  const router = await kernel.mount(new NyxRouterService({
    dbPath: join(dbDir, 'router.sqlite'),
    dailyBudgetUsd: Number.isFinite(dailyBudgetUsd) ? dailyBudgetUsd : 10,
    subscriptions,
  }))
  const missions = await kernel.mount(new NyxMissionsService({
    dbPath: join(dbDir, 'missions.sqlite'),
  }))
  const forge = await kernel.mount(new NyxForgeService({
    dbPath: join(dbDir, 'forge.sqlite'),
  }))
  const emailFrom = vault.resolve('EMAIL_FROM_ADDRESS')
  const emailTo = vault.resolve('EMAIL_DEFAULT_TO')
  const discordCh = vault.resolve('DISCORD_CHANNEL_ID')
  const slackCh = vault.resolve('SLACK_CHANNEL')
  const channels = await kernel.mount(new NyxChannelsService({
    dbPath: join(dbDir, 'channels.sqlite'),
    enableTelegramPolling: options.enableTelegramPolling ?? true,
    ...(discordCh === undefined ? {} : { discordDefaultChannelId: discordCh }),
    ...(slackCh === undefined ? {} : { slackDefaultChannel: slackCh }),
    ...(emailFrom === undefined ? {} : { emailFromAddress: emailFrom }),
    ...(emailTo === undefined ? {} : { emailDefaultTo: emailTo }),
  }))
  const skydive = await kernel.mount(new NyxSkydiveService({}))
  const cortex = await kernel.mount(new NyxCortexService({
    dbPath: join(dbDir, 'cortex.sqlite'),
    dreamIntervalMs: options.dreamIntervalMs ?? 6 * 3_600_000,
  }))
  const cdpUrl = vault.resolve('NYX_CDP_URL') ?? vault.resolve('SOVEREIGN_BROWSER_CDP_URL')
  const agent = await kernel.mount(new NyxAgentService({
    dbPath: join(dbDir, 'agent.sqlite'),
    workspaceRoot: options.workspaceRoot ?? process.cwd(),
    ...(cdpUrl === undefined ? {} : { cdpUrl }),
    schedulerIntervalMs: options.schedulerIntervalMs ?? 30_000,
  }))
  const web = await kernel.mount(new NyxWebService({}))

  // Wire live home PC GPU bridge discovery into the LLM gateway.
  llm.setDynamicEndpointResolver('pc-gpu', (model) => {
    const node = mesh.listOnlinePcGpuNodes()[0]
    if (node === undefined) return undefined
    return {
      provider: 'pc-gpu',
      model: model || node.models[0] || 'local-model',
      baseUrl: node.llmEndpoint,
      apiKey: vault.resolve('SOVEREIGN_PC_LLM_API_KEY') ?? 'local-pc',
    }
  })

  // Wire Telegram conversational commands and inline Sentinel approval cards.
  channels.setTelegramHooks({
    onApprovalDecision: (code, action, actor) => sentinel.decidePending(code, action, actor),
    onCommand: async ({ chatId, command }) => {
      if (command === 'status') {
        const h = pulse.health()
        const d = router.dailySummary()
        return `Nyx OS v${NYX_OS_VERSION}\nRAM: ${h.memoryUsedPercent}% | Load/core: ${h.loadPerCore}\nSpend: $${d.totalCostUsd.toFixed(4)} / $${d.dailyBudgetUsd.toFixed(2)} (Saved $${d.subscriptionSavedUsd.toFixed(2)})\nTools: ${tools.list().length}`
      }
      if (command === 'fleet') {
        const f = router.fleetStatus()
        const subs = f.subscriptions.map(s => `- ${s.label}: ${s.healthy ? 'ready' : 'cooldown'}`).join('\n')
        const gpu = f.pcGpuNodes.length > 0
          ? f.pcGpuNodes.map(n => `${n.nodeId} (${n.models.join(', ')})`).join('; ')
          : 'asleep'
        return `5-Crown Fleet\n${subs}\nPC GPU: ${gpu}`
      }
      if (command === 'new') {
        agent.deleteSession(`tg:${chatId}`)
        return 'Started a fresh Telegram session with Nyx.'
      }
      return 'Commands: /status, /fleet, /new, /approve <code>, /trust <code>, /deny <code>'
    },
    onMessage: async ({ chatId, text }) => {
      const res = await agent.chat({
        sessionId: `tg:${chatId}`,
        message: text,
        actor: `telegram:${chatId}`,
      })
      return res.text
    },
  })

  const offApproval = kernel.on<PendingImApproval>('sentinel:approval-requested', (approval) => {
    void channels.telegram?.sendApprovalRequest(approval)
  })

  return {
    homeDir,
    kernel,
    http,
    vault,
    prompts,
    tools,
    llm,
    memory,
    sentinel,
    pulse,
    mesh,
    router,
    missions,
    forge,
    channels,
    skydive,
    cortex,
    agent,
    web,
    listen: () => http.listen(),
    shutdown: async () => {
      offApproval()
      await http.close()
      await kernel.shutdown()
    },
  }
}
