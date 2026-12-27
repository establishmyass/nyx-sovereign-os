/**
 * The app on the owner's devices: its pages, everything they ask the server for, and the alerts.
 * @module @nyx-os/web
 */

import { NYX_VERSION } from '@nyx-os/slots'
import type { FinishedAnswer, NyxAgentService, NyxGoalsService } from '@nyx-os/agent'
import {
  BaseNyxService,
  openSseStream,
  writeJson,
  writeText,
  type CredentialsVault,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
} from '@nyx-os/kernel'
import type { PendingImApproval } from '@nyx-os/sentinel'
import { registerAbilityRoutes } from './ability-routes.ts'
import { registerAppFiles } from './app-files.ts'
import { registerAppRoutes } from './app-routes.ts'
import { registerAutonomyRoutes } from './autonomy-routes.ts'
import { registerBrowserRoutes } from './browser-routes.ts'
import { registerComputerRoutes } from './computer-routes.ts'
import { registerCrewRoutes } from './crew-routes.ts'
import { registerChatAppRoutes } from './chat-app-routes.ts'
import { registerHomeRoutes } from './home-routes.ts'
import { registerCodingRoutes } from './coding-routes.ts'
import { registerKeyRoutes } from './keys-routes.ts'
import { registerLearnedRoutes } from './learned-routes.ts'
import { registerMemoryRoutes } from './memory-routes.ts'
import { registerVersionRoutes } from './version-routes.ts'
import { registerLibraryRoutes, writePage } from './library-routes.ts'
import { registerLogRoutes } from './log-routes.ts'
import { registerPlanRoutes } from './plan-routes.ts'
import { registerPluginRoutes } from './plugin-routes.ts'
import { registerProviderRoutes } from './provider-routes.ts'
import { registerPushRoutes } from './push-routes.ts'
import { keepStreamAlive, registerRunRoutes } from './run-routes.ts'
import { registerServerCareRoutes } from './server-care-routes.ts'
import { registerWayOutRoutes } from './way-out-routes.ts'
import { registerWorkspaceRoutes } from './workspace-routes.ts'
import { registerSetupRoutes } from './setup-routes.ts'
import { WebPushHub, type PushMessage } from './web-push.ts'

export { CHOICE_IDS, PROVIDER_TIERS, activePair, chooseModels, dayCost, keyPage, readModelChoice, thinksWith, tiersOf } from './model-choice.ts'
export { PluginDesk, readPasted, wordsForTrouble, wordsOfCommand, type AddAnswer, type PluginView } from './plugin-desk.ts'
export { PLUGIN_PICKS, SKILL_PICKS, giveReadySkills, type PluginPick, type SkillPick } from './ready-made.ts'
export { helloOnTelegram } from './setup-routes.ts'
export { OUTSIDE_SETTING, STEP_IDS, SetupRecord, judgeSearch, ownersAccounts, telegramMark, telegramWorks, tryAccounts, type Check, type CheckResult, type StepId } from './setup-record.ts'
export { WebPushHub, createVapidAuthHeader, encryptWebPushPayload, getOrCreateVapidKeys } from './web-push.ts'
export { MEANING_SETTING } from './memory-routes.ts'

export interface NyxWebOptions {
  readonly maxBodyBytes?: number
}

/** What the app hears about while it is open. */
const EVENTS = [
  'sentinel:approval-requested',
  'sentinel:approval-resolved',
  'forge:draft-staged',
  'forge:draft-decided',
  'pulse:notify',
  'agent:run',
  'agent:answer',
  'agent:news',
  'agent:library',
  'agent:learned',
  'goals:changed',
  'coding:changed',
  'computer:changed',
]

const LINK_IS_OVER = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>This link is over</title><style>:root{color-scheme:dark light}body{display:grid;place-content:center;min-height:90vh;margin:0;padding:20px;font:16px/1.6 system-ui,sans-serif;text-align:center;background:#0B0E14;color:#E2E8F0}h1{font-size:28px;letter-spacing:-.02em;margin:0 0 4px;color:#22D3EE}p{margin:0;color:#94A3B8}</style><h1>This link is over</h1><p>Ask the person who sent it for a new one.</p></html>'

/** An alert about something that she wrote leads to the chat where it stands. */
const chatOf = (tags: readonly string[] | undefined): string | undefined => {
  const job = tags?.find(tag => /^coding:job_[a-f0-9]{8}$/.test(tag))
  if (job !== undefined) return `/settings?page=coding&job=${encodeURIComponent(job.slice(7))}`
  const chat = tags?.find(tag => tag.startsWith('chat:'))
  return chat === undefined ? undefined : `/?chat=${encodeURIComponent(chat.slice(5))}`
}

export class NyxWebService extends BaseNyxService {
  private readonly opts: NyxWebOptions
  private readonly disposers: Disposer[] = []
  private readonly pushHub = new WebPushHub()

  constructor(options: NyxWebOptions = {}) {
    super('web')
    this.opts = options
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    const http = kernel.get<NyxHttpServer>('http')
    if (http === undefined) return

    const push = (message: PushMessage): void => {
      const vault = kernel.get<CredentialsVault>('vault')
      const auth = kernel.get<{ listDevices(): readonly { readonly id: string }[] }>('auth')
      if (auth !== undefined) {
        const signedIn = new Set(auth.listDevices().map(device => device.id))
        this.pushHub.keepDevices(id => signedIn.has(id), vault)
      }
      void this.pushHub.broadcast(message, vault).catch(() => undefined)
    }
    this.disposers.push(
      kernel.on<{ title?: string; body?: string; urgency?: string; tags?: readonly string[] }>('pulse:notify', (msg) => {
        push({ title: msg.title ?? 'Nyx', body: String(msg.body ?? '').slice(0, 240), tag: `pulse-${Date.now()}`, url: chatOf(msg.tags) ?? '/activity' })
      }),
      kernel.on<{ id: string, title: string }>('forge:draft-staged', (draft) => {
        push({ title: 'Nyx prepared something for you', body: draft.title.slice(0, 200), tag: `draft-${draft.id}`, url: '/activity' })
      }),
      kernel.on<PendingImApproval>('sentinel:approval-requested', (question) => {
        const step = `${question.reason}\n${question.detail}`
        const isHandOver = question.toolName === 'browser:hand_over'
        // A goal asks in the chat where it began.
        const chat = kernel.get<NyxGoalsService>('goals')?.get(/^goal:([^:]+):/.exec(question.sessionId)?.[1] ?? '')?.chat ?? ''
        const fits = !isHandOver && question.detail !== '' && step.length <= 220 && question.needsDevice !== true
        push({
          title: isHandOver ? 'Nyx needs you in her browser' : 'Nyx needs your answer',
          body: isHandOver ? question.reason.slice(0, 220) : fits ? step : `${question.reason}\nOpen Nyx to read all of it.`,
          tag: `approval-${question.code}`,
          url: isHandOver ? '/settings?page=browser' : chat === '' ? `/activity?question=${question.code}` : `/?chat=${encodeURIComponent(chat)}`,
          ...(fits ? { approvalCode: question.code } : {}),
          ttlSec: Math.max(60, Math.round((question.expiresAt - Date.now()) / 1000)),
          urgent: true,
        })
      }),
      kernel.on<{ code: string }>('sentinel:approval-resolved', ({ code }) => { this.pushHub.withdraw(`approval-${code}`) }),
      kernel.on<{ id: string }>('forge:draft-decided', ({ id }) => { this.pushHub.withdraw(`draft-${id}`) }),
      kernel.on<FinishedAnswer>('agent:answer', (answer) => {
        if (answer.watched || !answer.actor.startsWith('web-app') || answer.text.trim() === '') return
        push({ title: 'Nyx answered', body: answer.text.slice(0, 200), tag: `chat-${answer.sessionId}`, url: `/?chat=${encodeURIComponent(answer.sessionId)}` })
      }),
    )

    const maxBodyBytes = this.opts.maxBodyBytes ?? 131_072
    const maxMediaBytes = Math.max(maxBodyBytes, 8_388_608)

    this.disposers.push(
      http.register({
        kind: 'exact',
        method: 'GET',
        path: '/api/health',
        auth: 'anonymous',
        handler: (_req, res) => {
          writeJson(res, 200, {
            ok: true,
            name: 'Nyx OS',
            version: NYX_VERSION,
            uptimeSec: Math.floor(process.uptime()),
          })
        },
      }),
      http.register({
        kind: 'prefix',
        method: 'GET',
        path: '/share/',
        auth: 'anonymous',
        handler: (_req, res, url) => {
          const agent = kernel.get<NyxAgentService>('agent')
          if (agent === undefined) {
            writeJson(res, 503, { ok: false, error: 'agent_unavailable' })
            return
          }
          let decoded: string
          try {
            decoded = decodeURIComponent(url.pathname.slice('/share/'.length))
          } catch {
            writeText(res, 403, 'text/html; charset=utf-8', LINK_IS_OVER, { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" })
            return
          }
          const id = decoded.split('/')[0] ?? ''
          const exp = Number(url.searchParams.get('exp') ?? '0')
          const sig = url.searchParams.get('sig') ?? ''
          const out = agent.verifyAndReadSharedArtifact(id, exp, sig)
          if (!out.ok) {
            writeText(res, 403, 'text/html; charset=utf-8', LINK_IS_OVER, { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" })
            return
          }
          writePage(res, out.html)
        },
      }),
    )

    this.disposers.push(
      ...registerAppFiles(http),
      ...registerRunRoutes(kernel, http, maxMediaBytes),
      ...registerHomeRoutes(kernel, http),
      ...registerChatAppRoutes(kernel, http),
      ...registerAppRoutes(kernel, http),
      ...registerAbilityRoutes(kernel, http),
      ...registerSetupRoutes(kernel, http),
      ...registerPlanRoutes(kernel, http),
      ...registerLibraryRoutes(kernel, http),
      ...registerComputerRoutes(kernel, http),
      ...registerCrewRoutes(kernel, http),
      ...registerAutonomyRoutes(kernel, http, maxBodyBytes),
      ...registerPluginRoutes(kernel, http),
      ...registerLearnedRoutes(kernel, http),
      ...registerMemoryRoutes(kernel, http),
      ...registerVersionRoutes(kernel, http),
      ...registerProviderRoutes(kernel, http),
      ...registerKeyRoutes(kernel, http),
      ...registerCodingRoutes(kernel, http),
      ...registerLogRoutes(kernel, http),
      ...registerBrowserRoutes(kernel, http, maxBodyBytes),
      ...registerPushRoutes(kernel, http, this.pushHub),
      ...registerServerCareRoutes(kernel, http),
      ...registerWayOutRoutes(http),
      ...registerWorkspaceRoutes(kernel, http),
      http.register({
        kind: 'exact',
        method: 'GET',
        path: '/api/events/stream',
        auth: 'required',
        handler: (_req, res) => {
          const sse = openSseStream(res)
          sse.comment('nyx-events-connected')
          keepStreamAlive(res, sse)
          const offs = EVENTS.map(name => kernel.on(name, (data) => { sse.send(name, data) }))
          res.on('close', () => {
            for (const off of offs) off()
            sse.close()
          })
        },
      }),
    )
  }

  override stop(): void {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    super.stop()
  }
}
