/**
 * @nyx-os/web — Unified zero-CDN Nyx OS Cockpit PWA & SSE Chat API service
 * mounted simultaneously at `/` and `/sovereign`.
 * @module @nyx-os/web
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  KNOWN_VAULT_SECRET_KEYS,
  captureRawBrowserFrame,
  dispatchBrowserRemoteInput,
  extractDocumentText,
  isBinaryDocument,
  type BrowserRemoteInput,
  type FinishedAnswer,
  type NyxAgentService,
} from '@nyx-os/agent'
import type { NyxChannelsService } from '@nyx-os/channels'
import type { NyxCortexService } from '@nyx-os/cortex'
import {
  isHttpJsonSpec,
  isShellTemplateSpec,
  type ForgedToolKind,
  type ForgedToolParameter,
  type ForgedToolSpec,
  type McpServerConfig,
  type NyxForgeService,
} from '@nyx-os/forge'
import {
  BaseNyxService,
  openSseStream,
  readBoundedBody,
  writeJson,
  writeText,
  type CredentialsVault,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
} from '@nyx-os/kernel'
import type { LlmAttachment, NyxLlmService, ProviderProtocol, ReasoningEffort } from '@nyx-os/llm'
import type {
  AvatarAccessoryId,
  AvatarColorId,
  AvatarExpressionId,
  AvatarShapeId,
  MemoryCategory,
  NyxMemoryService,
  PersonaArchetype,
  PersonaMood,
} from '@nyx-os/memory'
import type { MeshNodeKind, MeshPlatform, NyxMeshService } from '@nyx-os/mesh'
import type { NyxMissionsService } from '@nyx-os/missions'
import type { NyxPulseService, PulseUrgency } from '@nyx-os/pulse'
import {
  MODEL_ROLE_IDS,
  type ModelRoleId,
  type NyxRouterService,
  type RoutingPriority,
} from '@nyx-os/router'
import type { ApprovalDecisionAction, NyxSentinelService, PendingImApproval } from '@nyx-os/sentinel'
import type {
  NyxSkydiveService,
  SkydiveGuiActionKind,
  SkydiveHudKind,
  SkydiveMode,
  SkydiveSurface,
} from '@nyx-os/skydive'
import { registerAppFiles } from './app-files.ts'
import { registerAppRoutes } from './app-routes.ts'
import { keepStreamAlive, registerRunRoutes } from './run-routes.ts'
import { NYX_ICON_SVG, buildManifestJson, renderCockpitHtml } from './ui-html.ts'
import { registerCrewRoutes } from './crew-routes.ts'
import { registerLibraryRoutes, writePage } from './library-routes.ts'
import { registerPlanRoutes } from './plan-routes.ts'
import { WebPushHub, type PushMessage } from './web-push.ts'

export { NYX_ICON_SVG, SOVEREIGN_ICON_SVG, buildManifestJson, renderCockpitHtml } from './ui-html.ts'
export { WebPushHub, createVapidAuthHeader, encryptWebPushPayload, getOrCreateVapidKeys } from './web-push.ts'

const MEMORY_CATEGORIES = new Set<MemoryCategory>([
  'identity', 'preference', 'goal', 'relationship', 'project', 'routine', 'episodic', 'knowledge',
])
const PULSE_URGENCIES = new Set<PulseUrgency>(['low', 'normal', 'high', 'critical'])
const APPROVAL_ACTIONS = new Set<ApprovalDecisionAction>(['approve', 'trust', 'deny'])
const VALID_ROLES = new Set<string>(MODEL_ROLE_IDS)
const VALID_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'max'])
const VALID_PRIORITIES = new Set<RoutingPriority>([
  'balanced', 'quality', 'latency', 'cost', 'pc-gpu-preferred', 'sovereign-local',
])

const SW_JS = `self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('push',e=>{let p={title:'Nyx OS',body:'Notification',url:'/'};try{if(e.data){const j=e.data.json();p=Object.assign(p,j);}}catch{if(e.data)p.body=e.data.text();}e.waitUntil(self.registration.showNotification(p.title,{body:p.body,tag:p.tag||'nyx-os',data:{url:p.url||'/'}}));});self.addEventListener('notificationclick',e=>{e.notification.close();const u=(e.notification.data&&e.notification.data.url)||'/';e.waitUntil(self.clients.matchAll({type:'window'}).then(cs=>{for(const c of cs){if('focus' in c)return c.focus();}return self.clients.openWindow(u);}));});`

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

export interface NyxWebOptions {
  readonly title?: string
  readonly browserLivePath?: string
  readonly maxBodyBytes?: number
}

const LINK_IS_OVER = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>This link is over</title><style>:root{color-scheme:light dark}body{display:grid;place-content:center;min-height:90vh;margin:0;padding:20px;font:17px/1.6 system-ui,sans-serif;text-align:center}</style><h1>This link is over</h1><p>Ask the person who sent it for a new one.</p></html>'

/** An alert about something that she wrote leads to the chat where it stands. */
const chatOf = (tags: readonly string[] | undefined): string | undefined => {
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
        // Approve on the alert itself only when the alert shows the whole step.
        const step = `${question.reason}\n${question.detail}`
        const fits = question.detail !== '' && step.length <= 220
        push({
          title: 'Nyx needs your answer',
          body: fits ? step : `${question.reason}\nOpen Nyx to read all of it.`,
          tag: `approval-${question.code}`,
          url: `/activity?question=${question.code}`,
          ...(fits ? { approvalCode: question.code } : {}),
          ttlSec: Math.max(60, Math.round((question.expiresAt - Date.now()) / 1000)),
          urgent: true,
        })
      }),
      kernel.on<{ code: string }>('sentinel:approval-resolved', ({ code }) => { this.pushHub.withdraw(`approval-${code}`) }),
      kernel.on<{ id: string }>('forge:draft-decided', ({ id }) => { this.pushHub.withdraw(`draft-${id}`) }),
      kernel.on<FinishedAnswer>('agent:answer', (answer) => {
        // Only for a question from the app that nobody is reading along with.
        if (answer.watched || !answer.actor.startsWith('web-app') || answer.text.trim() === '') return
        push({ title: 'Nyx answered', body: answer.text.slice(0, 200), tag: `chat-${answer.sessionId}`, url: `/?chat=${encodeURIComponent(answer.sessionId)}` })
      }),
    )

    const title = this.opts.title ?? 'Nyx OS v4.1 · Sovereign Agent Cockpit'
    const browserLivePath = this.opts.browserLivePath ?? '/browser-live/vnc.html?autoconnect=true&resize=scale&path=browser-live/websockify'
    const maxBodyBytes = this.opts.maxBodyBytes ?? 131_072
    const maxMediaBytes = Math.max(maxBodyBytes, 8_388_608)

    // Public liveness endpoint for Docker/Caddy/systemd healthchecks.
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
            version: '4.1.0',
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
          const agent = this.kernelRef?.get<NyxAgentService>('agent')
          if (agent === undefined) {
            writeJson(res, 503, { ok: false, error: 'agent_unavailable' })
            return
          }
          const id = decodeURIComponent(url.pathname.slice('/share/'.length)).split('/')[0] ?? ''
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

    this.disposers.push(...registerRunRoutes(kernel, http, maxMediaBytes), ...registerAppFiles(http), ...registerAppRoutes(kernel, http), ...registerPlanRoutes(kernel, http), ...registerLibraryRoutes(kernel, http), ...registerCrewRoutes(kernel, http))

    // The app lives at `/`. The cockpit is the advanced view. Its API also answers at `/`, for programs that use it.
    for (const base of ['', '/cockpit', '/sovereign']) {
      const pages = {
        en: renderCockpitHtml({ basePath: base, title, browserLivePath }, 'en'),
        zh: renderCockpitHtml({ basePath: base, title, browserLivePath }, 'zh'),
      }
      const manifest = buildManifestJson(base, title)
      if (base !== '') {
        this.disposers.push(
          http.register({
            kind: 'exact',
            method: 'GET',
            path: base,
            auth: 'required',
            handler: (req, res, url) => {
              const wanted = url.searchParams.get('lang')
              const cookieLang = /(?:^|;\s*)nyx_lang=(zh|en)\b/.exec(req.headers.cookie ?? '')?.[1] as 'zh' | 'en' | undefined
              const acceptZh = /^\s*zh\b/i.test(req.headers['accept-language'] ?? '')
              const remembered = cookieLang ?? (acceptZh ? 'zh' : 'en')
              const language = wanted === 'zh' || wanted === 'en' ? wanted : remembered
              if (wanted === 'zh' || wanted === 'en') res.setHeader('set-cookie', `nyx_lang=${language}; Path=/; Max-Age=31536000; SameSite=Lax`)
              writeText(res, 200, 'text/html; charset=utf-8', pages[language])
            },
          }),
          http.register({
            kind: 'exact',
            method: 'GET',
            path: `${base}/manifest.webmanifest`,
            auth: 'anonymous',
            handler: (_req, res) => {
              writeText(res, 200, 'application/manifest+json; charset=utf-8', manifest)
            },
          }),
          http.register({
            kind: 'exact',
            method: 'GET',
            path: `${base}/sw.js`,
            auth: 'anonymous',
            handler: (_req, res) => {
              writeText(res, 200, 'application/javascript; charset=utf-8', SW_JS)
            },
          }),
        )
      }
      this.disposers.push(
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/icon.svg`,
          auth: 'anonymous',
          handler: (_req, res) => {
            writeText(res, 200, 'image/svg+xml; charset=utf-8', NYX_ICON_SVG)
          },
        }),
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/api/overview`,
          auth: 'required',
          handler: async (_req, res) => {
            writeJson(res, 200, await this.buildOverview())
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: `${base}/api/action`,
          auth: 'required',
          handler: async (req, res) => {
            await this.handleAction(req, res, maxBodyBytes)
          },
        }),
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/api/sessions`,
          auth: 'required',
          handler: (_req, res) => {
            const agent = this.kernelRef?.get<NyxAgentService>('agent')
            writeJson(res, 200, { ok: true, sessions: agent?.listSessions(50) ?? [] })
          },
        }),
        http.register({
          kind: 'exact',
          method: 'DELETE',
          path: `${base}/api/sessions`,
          auth: 'required',
          handler: (_req, res, url) => {
            const agent = this.kernelRef?.get<NyxAgentService>('agent')
            const id = url.searchParams.get('id') ?? ''
            writeJson(res, 200, { ok: true, deleted: agent?.deleteSession(id) ?? false })
          },
        }),
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/api/sessions/messages`,
          auth: 'required',
          handler: (_req, res, url) => {
            const agent = this.kernelRef?.get<NyxAgentService>('agent')
            const sessionId = url.searchParams.get('sessionId') ?? ''
            writeJson(res, 200, { ok: true, messages: agent?.listMessages(sessionId, 200) ?? [] })
          },
        }),
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/api/sessions/search`,
          auth: 'required',
          handler: (_req, res, url) => {
            const agent = this.kernelRef?.get<NyxAgentService>('agent')
            const q = url.searchParams.get('q') ?? ''
            writeJson(res, 200, { ok: true, hits: agent?.searchSessions(q, 20) ?? [] })
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: `${base}/api/chat/stream`,
          auth: 'required',
          handler: async (req, res) => {
            await this.handleChatStream(req, res, maxMediaBytes)
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: `${base}/api/chat/stop`,
          auth: 'required',
          handler: async (req, res) => {
            const raw = await readBoundedBody(req, maxBodyBytes)
            if (raw === undefined) {
              writeJson(res, 413, { ok: false, error: 'payload_too_large' })
              return
            }
            let body: Record<string, unknown> = {}
            try { body = asRecord(JSON.parse(raw.toString('utf8'))) } catch { body = {} }
            const sessionId = asString(body.sessionId) ?? ''
            const agent = this.kernelRef?.get<NyxAgentService>('agent')
            writeJson(res, 200, { ok: true, stopped: sessionId ? (agent?.abortSession(sessionId) ?? false) : false })
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: `${base}/api/voice/turn`,
          auth: 'required',
          handler: async (req, res) => {
            await this.handleVoiceTurn(req, res, maxMediaBytes)
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: `${base}/api/voice/tts`,
          auth: 'required',
          handler: async (req, res) => {
            const raw = await readBoundedBody(req, maxBodyBytes)
            if (raw === undefined) { writeJson(res, 413, { ok: false, error: 'payload_too_large' }); return }
            let body: Record<string, unknown> = {}
            try { body = asRecord(JSON.parse(raw.toString('utf8'))) } catch { body = {} }
            const text = asString(body.text)
            if (!text) { writeJson(res, 400, { ok: false, error: 'missing_text' }); return }
            const llm = this.kernelRef?.get<NyxLlmService>('llm')
            if (llm === undefined) {
              writeJson(res, 200, { ok: false, fallback: 'browser-speech', reason: 'llm_unavailable' })
              return
            }
            try {
              const audio = await llm.synthesizeSpeech({ text: text.slice(0, 1200) })
              writeJson(res, 200, { ok: true, ...audio })
            } catch (error) {
              writeJson(res, 200, {
                ok: false,
                fallback: 'browser-speech',
                reason: error instanceof Error ? error.message : String(error),
              })
            }
          },
        }),
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/api/push/vapid-public-key`,
          auth: 'required',
          handler: (_req, res) => {
            const status = this.pushHub.status(this.kernelRef?.get<CredentialsVault>('vault'))
            writeJson(res, 200, { ok: true, ...status })
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: `${base}/api/push/subscribe`,
          auth: 'required',
          handler: async (req, res) => {
            const raw = await readBoundedBody(req, 16_384)
            if (raw === undefined) { writeJson(res, 413, { ok: false, error: 'payload_too_large' }); return }
            try {
              const p = asRecord(JSON.parse(raw.toString('utf8')))
              const keys = asRecord(p.keys)
              const endpoint = asString(p.endpoint)
              const p256dh = asString(keys.p256dh)
              const auth = asString(keys.auth)
              // The server's own token is no device, so its alerts don't end with one.
              const principalId = http.principalOf(req)?.id
              const deviceId = this.kernelRef?.get<{ listDevices(): readonly { readonly id: string }[] }>('auth')
                ?.listDevices().find(device => device.id === principalId)?.id
              if (!endpoint?.startsWith('https://') || !p256dh || !auth) {
                writeJson(res, 400, { ok: false, error: 'invalid_subscription' })
                return
              }
              this.pushHub.subscribe({ endpoint, keys: { p256dh, auth }, ...(deviceId === undefined ? {} : { deviceId }) }, this.kernelRef?.get<CredentialsVault>('vault'))
              writeJson(res, 200, { ok: true, ...this.pushHub.status(this.kernelRef?.get<CredentialsVault>('vault')) })
            } catch (error) {
              writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
            }
          },
        }),
        http.register({
          kind: 'exact',
          method: 'DELETE',
          path: `${base}/api/push/subscribe`,
          auth: 'required',
          handler: async (req, res, url) => {
            let endpoint = url.searchParams.get('endpoint') ?? ''
            if (!endpoint) {
              const raw = await readBoundedBody(req, 16_384)
              if (raw) {
                try { endpoint = asString(asRecord(JSON.parse(raw.toString('utf8'))).endpoint) ?? '' } catch { endpoint = '' }
              }
            }
            const removed = endpoint ? this.pushHub.unsubscribe(endpoint, this.kernelRef?.get<CredentialsVault>('vault')) : false
            writeJson(res, 200, { ok: true, removed, ...this.pushHub.status(this.kernelRef?.get<CredentialsVault>('vault')) })
          },
        }),
        // The Android app has no push service behind it. It keeps this line open and shows the alerts itself.
        // Removing the device cuts the line, as it does with every other one.
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/api/push/stream`,
          auth: 'required',
          handler: (req, res) => {
            const seen = String(req.headers['last-event-id'] ?? '')
            const sse = openSseStream(res)
            // Each sign of life wakes the phone's radio, so there are few.
            keepStreamAlive(res, sse, 120_000)
            const close = this.pushHub.openAppLine(/^\d{1,16}$/.test(seen) ? Number(seen) : undefined, (alert) => { sse.send(alert.event, alert.data, alert.id) })
            sse.send('ready', {}, this.pushHub.lastAlertId)
            res.on('close', () => {
              close()
              sse.close()
            })
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: `${base}/api/push/test`,
          auth: 'required',
          handler: async (_req, res) => {
            const out = await this.pushHub.broadcast({
              title: 'Alerts are on',
              body: 'This is how Nyx reaches you when something needs your yes.',
              tag: 'nyx-test',
            }, this.kernelRef?.get<CredentialsVault>('vault'))
            writeJson(res, 200, { ok: true, ...out })
          },
        }),
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/api/oauth/callback`,
          auth: 'anonymous',
          handler: async (_req, res, url) => {
            const code = url.searchParams.get('code') ?? ''
            const state = url.searchParams.get('state') ?? ''
            const llm = this.kernelRef?.get<NyxLlmService>('llm')
            const vault = this.kernelRef?.get<CredentialsVault>('vault')
            if (!code || !state || llm === undefined) {
              writeText(res, 400, 'text/html; charset=utf-8', '<!doctype html><html><body style="font-family:system-ui;background:#0d0e11;color:#f2f3f5;padding:32px;"><h3>OAuth callback incomplete</h3><p>Missing code, state, or LLM service.</p></body></html>')
              return
            }
            try {
              const out = await llm.oauth.completePkceFlow({ state, code }, vault)
              writeText(res, 200, 'text/html; charset=utf-8', `<!doctype html><html><body style="font-family:system-ui;background:#0d0e11;color:#f2f3f5;padding:32px;"><h3>Connected ${out.providerId}</h3><p>Token encrypted in Vault. You can close this tab and return to Nyx OS.</p><script>setTimeout(()=>window.close(),1200)</script></body></html>`)
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error)
              writeText(res, 400, 'text/html; charset=utf-8', `<!doctype html><html><body style="font-family:system-ui;background:#0d0e11;color:#f2f3f5;padding:32px;"><h3>OAuth Error</h3><p>${msg.replaceAll('<', '&lt;')}</p></body></html>`)
            }
          },
        }),
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/api/browser/frame`,
          auth: 'required',
          handler: async (_req, res, url) => {
            const agent = this.kernelRef?.get<NyxAgentService>('agent')
            if (agent === undefined) {
              writeJson(res, 503, { ok: false, error: 'agent_unavailable' })
              return
            }
            try {
              const format = url.searchParams.get('format') === 'jpeg' ? 'jpeg' : 'png'
              const frame = await captureRawBrowserFrame(agent.cdpBaseUrl, { format, quality: 68 })
              writeJson(res, 200, frame)
            } catch (error) {
              writeJson(res, 502, { ok: false, error: error instanceof Error ? error.message : String(error) })
            }
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: `${base}/api/browser/input`,
          auth: 'required',
          handler: async (req, res) => {
            const raw = await readBoundedBody(req, maxBodyBytes)
            if (raw === undefined) {
              writeJson(res, 413, { ok: false, error: 'payload_too_large' })
              return
            }
            const agent = this.kernelRef?.get<NyxAgentService>('agent')
            if (agent === undefined) {
              writeJson(res, 503, { ok: false, error: 'agent_unavailable' })
              return
            }
            try {
              const p = asRecord(JSON.parse(raw.toString('utf8')))
              const validKinds = new Set(['click', 'wheel', 'text', 'key', 'navigate'])
              const kind = (typeof p.kind === 'string' && validKinds.has(p.kind) ? p.kind : 'click') as BrowserRemoteInput['kind']
              const navAction = p.navAction === 'back' || p.navAction === 'forward' || p.navAction === 'reload'
                ? p.navAction
                : undefined
              const out = await dispatchBrowserRemoteInput(agent.cdpBaseUrl, {
                kind,
                ...(typeof p.x === 'number' ? { x: p.x } : {}),
                ...(typeof p.y === 'number' ? { y: p.y } : {}),
                ...(p.button === 'right' || p.button === 'left' ? { button: p.button } : {}),
                ...(typeof p.deltaX === 'number' ? { deltaX: p.deltaX } : {}),
                ...(typeof p.deltaY === 'number' ? { deltaY: p.deltaY } : {}),
                ...(typeof p.text === 'string' ? { text: p.text } : {}),
                ...(typeof p.key === 'string' ? { key: p.key } : {}),
                ...(typeof p.url === 'string' ? { url: p.url } : {}),
                ...(navAction === undefined ? {} : { navAction }),
              })
              writeJson(res, 200, out)
            } catch (error) {
              writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
            }
          },
        }),
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/api/skydive/frame`,
          auth: 'required',
          handler: (_req, res) => {
            const skydive = this.kernelRef?.get<NyxSkydiveService>('skydive')
            writeJson(res, 200, {
              ok: true,
              frame: skydive?.getLatestVisualFrame() ?? null,
              annotations: skydive?.snapshot().annotations ?? [],
              state: skydive?.snapshot().state ?? 'idle',
            })
          },
        }),
        http.register({
          kind: 'exact',
          method: 'GET',
          path: `${base}/api/events/stream`,
          auth: 'required',
          handler: (_req, res) => {
            const sse = openSseStream(res)
            sse.comment('nyx-events-connected')
            keepStreamAlive(res, sse)
            const offs = [
              'sentinel:approval-requested',
              'sentinel:approval-resolved',
              'forge:draft-staged',
              'forge:draft-decided',
              'browser:takeover-requested',
              'commerce:checkout-staged',
              'pulse:notify',
              'agent:run',
              'agent:answer',
              'agent:library',
            ].map(name => kernel.on(name, (data) => { sse.send(name, data) }))
            res.on('close', () => {
              for (const off of offs) off()
              sse.close()
            })
          },
        }),
      )
    }
  }

  override stop(): void {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    super.stop()
  }

  private async buildOverview(): Promise<object> {
    const memory = this.kernelRef?.get<NyxMemoryService>('memory')
    const sentinel = this.kernelRef?.get<NyxSentinelService>('sentinel')
    const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
    const router = this.kernelRef?.get<NyxRouterService>('router')
    const missions = this.kernelRef?.get<NyxMissionsService>('missions')
    const forge = this.kernelRef?.get<NyxForgeService>('forge')
    const channels = this.kernelRef?.get<NyxChannelsService>('channels')
    const mesh = this.kernelRef?.get<NyxMeshService>('mesh')
    const cortex = this.kernelRef?.get<NyxCortexService>('cortex')
    const skydive = this.kernelRef?.get<NyxSkydiveService>('skydive')
    const agent = this.kernelRef?.get<NyxAgentService>('agent')
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    const llm = this.kernelRef?.get<NyxLlmService>('llm')

    return {
      generatedAt: Date.now(),
      persona: memory === undefined ? null : memory.getPersona(),
      botAvatars: memory === undefined ? [] : memory.listBotAvatars(),
      memory: memory === undefined ? null : {
        stats: memory.stats(),
        recent: memory.listRecent(30),
        commitments: memory.listCommitments('open'),
        entities: memory.listEntities(30),
      },
      sentinel: sentinel === undefined ? null : {
        audit: sentinel.verifyAuditChain(),
        breaker: sentinel.breakerSnapshot(),
        pending: sentinel.pendingApprovals(),
        leases: sentinel.activeTrustLeases(),
        taints: sentinel.taintStatus(),
        recentAudit: sentinel.recentAudit(30),
      },
      pulse: pulse === undefined ? null : {
        health: pulse.health(),
        bufferedCount: pulse.pendingDigestCount(),
        recent: pulse.recentPulses(15),
      },
      router: router === undefined ? null : {
        daily: router.dailySummary(),
        recentDays: router.recentDays(14),
      },
      routerFleet: router === undefined ? null : router.fleetStatus(),
      routerBandit: router === undefined ? [] : router.listBanditArms(),
      routerRoles: router === undefined ? [] : router.listRoleRoutes(),
      routingProfiles: router === undefined ? [] : router.listRoutingProfiles(),
      customProviders: router === undefined ? [] : router.listCustomProviders(),
      modelCatalog: llm === undefined ? [] : llm.listProviderStatuses(),
      missions: missions === undefined ? null : missions.listMissions(),
      missionsReflections: missions === undefined ? [] : missions.listReflections(15),
      forge: forge === undefined ? null : forge.listTools(),
      forgeHealth: forge === undefined ? null : forge.healthAudit(),
      mcpServers: forge === undefined ? [] : forge.listMcpServers(),
      drafts: forge === undefined ? [] : forge.listDrafts(),
      channels: channels === undefined ? null : {
        status: await channels.listChannels(),
        inbox: channels.listInbox(25),
        access: channels.listAccess(),
        blocked: channels.listBlockedSenders(),
      },
      mesh: mesh === undefined ? null : {
        nodes: mesh.listNodes(),
        iotConfigured: await mesh.isHomeAssistantConfigured(),
      },
      a2aTasks: mesh === undefined ? [] : mesh.listA2ATasks(20),
      cortex: cortex === undefined ? null : {
        status: cortex.cognitiveStatus(),
        anticipation: cortex.anticipateNeeds(),
        dreams: cortex.listDreams(10),
      },
      skydive: skydive === undefined ? null : skydive.snapshot(),
      sessions: agent === undefined ? [] : agent.listSessions(20),
      teammates: agent === undefined ? [] : agent.listTeammates(),
      skills: agent === undefined ? [] : agent.listSkills(),
      skillDiffs: agent === undefined ? [] : agent.listPendingSkillDiffs(),
      artifacts: agent === undefined ? [] : agent.listArtifactsWithShareLinks(24),
      commerceOrders: agent === undefined ? [] : agent.listCommerceOrders(20),
      vaultStatus: vault === undefined ? [] : vault.listSecretStatus(KNOWN_VAULT_SECRET_KEYS),
      vaultKeys: vault === undefined ? [] : vault.listVaultKeys(),
      planSignIn: llm?.allowPlanSignIn ?? false,
      oauthStatuses: llm === undefined ? [] : llm.oauth.listStatuses(vault),
      pairingCodes: mesh === undefined ? [] : mesh.listPairingCodes(),
      pushStatus: this.pushHub.status(vault),
    }
  }

  private async handleChatStream(req: IncomingMessage, res: ServerResponse, maxBodyBytes: number): Promise<void> {
    const raw = await readBoundedBody(req, maxBodyBytes)
    if (raw === undefined) {
      writeJson(res, 413, { ok: false, error: 'payload_too_large' })
      return
    }
    let body: Record<string, unknown>
    try {
      body = asRecord(JSON.parse(raw.toString('utf8')))
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid_json' })
      return
    }
    const message = asString(body.message)
    if (message === undefined) {
      writeJson(res, 400, { ok: false, error: 'missing_message' })
      return
    }
    const agent = this.kernelRef?.get<NyxAgentService>('agent')
    if (agent === undefined) {
      writeJson(res, 503, { ok: false, error: 'agent_service_unavailable' })
      return
    }
    const sessionId = asString(body.sessionId)
    const rawRole = asString(body.role)
    const role: ModelRoleId | undefined = rawRole !== undefined && VALID_ROLES.has(rawRole)
      ? rawRole as ModelRoleId
      : undefined
    const teammateId = asString(body.teammateId)
    const routeOverride = asString(body.routeOverride)
    const rawEffort = asString(body.reasoningEffort)
    const reasoningEffort: ReasoningEffort | undefined = rawEffort !== undefined && VALID_EFFORTS.has(rawEffort as ReasoningEffort)
      ? rawEffort as ReasoningEffort
      : undefined
    const attachments = Array.isArray(body.attachments) ? body.attachments as LlmAttachment[] : undefined

    let run: ReturnType<NyxAgentService['startRun']>
    try {
      run = agent.startRun({
        ...(sessionId === undefined ? {} : { sessionId }),
        message,
        ...(role === undefined ? {} : { role }),
        ...(teammateId === undefined ? {} : { teammateId }),
        ...(routeOverride === undefined ? {} : { routeOverride }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
        actor: 'web-cockpit',
        durable: true,
      })
    } catch (error) {
      writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }
    // Closing the page ends only this stream. The answer goes on, and any device can join it again.
    const sse = openSseStream(res)
    const isThisTurn = (ev: unknown): boolean => {
      const sid = (ev as { sessionId?: unknown } | null)?.sessionId
      // Helpers that this turn started have the turn's id as a prefix.
      return typeof sid !== 'string' || sid === '' || sid === run.sessionId || sid.startsWith(`${run.sessionId}:sub:`)
    }
    const offs = ([
      ['forge:draft-staged', 'draft-staged'],
      ['commerce:checkout-staged', 'commerce-staged'],
      ['browser:takeover-requested', 'takeover-requested'],
    ] as const).map(([source, name]) => this.kernelRef?.on(source, (d) => { if (isThisTurn(d)) sse.send(name, d) }))
    const finish = (): void => {
      for (const off of offs) off?.()
      sse.close()
    }
    const leave = agent.followRun(run.runId, 0, ({ event }) => {
      if (event.type === 'approval') sse.send('approval-requested', event.approval)
      else if (event.type === 'failed') sse.send('error', { error: event.error })
      else sse.send(event.type, event)
    }, finish)
    res.on('close', () => {
      leave?.()
      finish()
    })
  }

  private async handleVoiceTurn(req: IncomingMessage, res: ServerResponse, maxBodyBytes: number): Promise<void> {
    const raw = await readBoundedBody(req, maxBodyBytes)
    if (raw === undefined) {
      writeJson(res, 413, { ok: false, error: 'payload_too_large' })
      return
    }
    const llm = this.kernelRef?.get<NyxLlmService>('llm')
    const agent = this.kernelRef?.get<NyxAgentService>('agent')
    if (llm === undefined || agent === undefined) {
      writeJson(res, 503, { ok: false, error: 'voice_services_unavailable' })
      return
    }
    try {
      const body = asRecord(JSON.parse(raw.toString('utf8')))
      const audioBase64 = asString(body.audioBase64)
      if (audioBase64 === undefined) {
        writeJson(res, 400, { ok: false, error: 'missing_audioBase64' })
        return
      }
      const mimeType = asString(body.mimeType) ?? 'audio/webm'
      const stt = await llm.transcribeAudio({ dataBase64: audioBase64, mimeType })
      const sessionId = asString(body.sessionId)
      const rawRole = asString(body.role)
      const role: ModelRoleId | undefined = rawRole !== undefined && VALID_ROLES.has(rawRole)
        ? rawRole as ModelRoleId
        : undefined
      const turn = await agent.chat({
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(role === undefined ? {} : { role }),
        message: stt.text,
        actor: 'web-voice',
      })
      let replyAudio: { mimeType: string; dataBase64: string; provider: string } | undefined
      if (body.synthesizeReply === true && turn.text.trim().length > 0) {
        replyAudio = await llm.synthesizeSpeech({ text: turn.text }).catch(() => undefined)
      }
      writeJson(res, 200, {
        ok: true,
        transcript: stt.text,
        sttProvider: stt.provider,
        sessionId: turn.sessionId,
        text: turn.text,
        routeUsed: turn.routeUsed,
        ...(replyAudio === undefined ? {} : { replyAudio }),
      })
    } catch (error) {
      writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  private async handleAction(req: IncomingMessage, res: ServerResponse, maxBodyBytes: number): Promise<void> {
    const raw = await readBoundedBody(req, maxBodyBytes)
    if (raw === undefined) {
      writeJson(res, 413, { ok: false, error: 'payload_too_large' })
      return
    }
    let body: Record<string, unknown>
    try {
      body = asRecord(JSON.parse(raw.toString('utf8')))
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid_json' })
      return
    }
    const action = asString(body.action)
    const payload = asRecord(body.payload)
    if (action === undefined) {
      writeJson(res, 400, { ok: false, error: 'missing_action' })
      return
    }
    try {
      const result = await this.dispatchAction(action, payload)
      writeJson(res, 200, { ok: true, action, result })
    } catch (error) {
      writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  private async dispatchAction(action: string, payload: Record<string, unknown>): Promise<unknown> {
    if (action === 'memory.add') {
      const memory = this.kernel.require<NyxMemoryService>('memory')
      const content = asString(payload.content)
      if (content === undefined) throw new Error('Memory content is required.')
      const rawCat = asString(payload.category)
      const category: MemoryCategory = rawCat !== undefined && MEMORY_CATEGORIES.has(rawCat as MemoryCategory)
        ? rawCat as MemoryCategory
        : 'knowledge'
      const key = asString(payload.key)
      return memory.remember({
        ...(key === undefined ? {} : { key }),
        category,
        content,
        pinned: payload.pinned === true,
        source: 'console',
      })
    }

    if (action === 'memory.forget') {
      const memory = this.kernel.require<NyxMemoryService>('memory')
      const idOrKey = asString(payload.idOrKey)
      if (idOrKey === undefined) throw new Error('idOrKey is required.')
      return { deleted: memory.forget(idOrKey) }
    }

    if (action === 'commitment.add') {
      const memory = this.kernel.require<NyxMemoryService>('memory')
      const title = asString(payload.title)
      if (title === undefined) throw new Error('Commitment title is required.')
      const note = asString(payload.note)
      return memory.addCommitment({ title, ...(note === undefined ? {} : { note }) })
    }

    if (action === 'commitment.done') {
      const memory = this.kernel.require<NyxMemoryService>('memory')
      const id = asString(payload.id)
      if (id === undefined) throw new Error('Commitment id is required.')
      return { updated: memory.completeCommitment(id) }
    }

    if (action === 'sentinel.decide') {
      const sentinel = this.kernel.require<NyxSentinelService>('sentinel')
      const code = asString(payload.code)
      const decision = asString(payload.decision)
      if (code === undefined || decision === undefined || !APPROVAL_ACTIONS.has(decision as ApprovalDecisionAction)) {
        throw new Error('Valid approval code and decision (approve|trust|deny) are required.')
      }
      return { resolved: sentinel.decidePending(code, decision as ApprovalDecisionAction, 'web-console') }
    }

    if (action === 'sentinel.clearTaint') {
      const sentinel = this.kernel.require<NyxSentinelService>('sentinel')
      const sessionId = asString(payload.sessionId)
      if (sessionId === undefined) throw new Error('sessionId is required.')
      return { sessionId, cleared: sentinel.clearTaint(sessionId) }
    }

    if (action === 'pulse.notify') {
      const pulse = this.kernel.require<NyxPulseService>('pulse')
      const title = asString(payload.title)
      const body = asString(payload.body)
      if (title === undefined || body === undefined) throw new Error('Pulse title and body are required.')
      const rawUrgency = asString(payload.urgency)
      const urgency: PulseUrgency = rawUrgency !== undefined && PULSE_URGENCIES.has(rawUrgency as PulseUrgency)
        ? rawUrgency as PulseUrgency
        : 'normal'
      return pulse.notify({ title, body, urgency, source: asString(payload.source) ?? 'console' })
    }

    if (action === 'pulse.flush') {
      return this.kernel.require<NyxPulseService>('pulse').flushDigest()
    }

    if (action === 'mission.create') {
      const missions = this.kernel.require<NyxMissionsService>('missions')
      const title = asString(payload.title)
      const objective = asString(payload.objective)
      if (title === undefined || objective === undefined) throw new Error('Mission title and objective are required.')
      const rawSteps = Array.isArray(payload.steps) ? payload.steps : []
      const steps = rawSteps
        .map(item => asRecord(item))
        .map((step) => {
          const stepTitle = asString(step.title)
          const verification = asString(step.verification)
          if (stepTitle === undefined) return undefined
          return { title: stepTitle, ...(verification === undefined ? {} : { verification }) }
        })
        .filter((item): item is { title: string; verification?: string } => item !== undefined)
      return missions.createMission({
        title,
        objective,
        priority: typeof payload.priority === 'number' ? payload.priority : 3,
        steps,
      })
    }

    if (action === 'mission.complete') {
      const missions = this.kernel.require<NyxMissionsService>('missions')
      const missionId = asString(payload.missionId)
      if (missionId === undefined) throw new Error('missionId is required.')
      return missions.completeMission({
        missionId,
        summary: asString(payload.summary) ?? 'Completed via Nyx OS Cockpit',
        force: payload.force === true,
      })
    }

    if (action === 'mission.reflect') {
      const missions = this.kernel.require<NyxMissionsService>('missions')
      const triggerPattern = asString(payload.triggerPattern)
      const failureSummary = asString(payload.failureSummary)
      const rootCause = asString(payload.rootCause)
      const preventiveRule = asString(payload.preventiveRule)
      if (!triggerPattern || !failureSummary || !rootCause || !preventiveRule) {
        throw new Error('mission.reflect requires triggerPattern, failureSummary, rootCause, and preventiveRule.')
      }
      const missionId = asString(payload.missionId)
      return missions.recordReflection({
        ...(missionId === undefined ? {} : { missionId }),
        triggerPattern,
        failureSummary,
        rootCause,
        preventiveRule,
      })
    }

    if (action === 'forge.create') {
      const forge = this.kernel.require<NyxForgeService>('forge')
      const name = asString(payload.name)
      const description = asString(payload.description)
      const kind = asString(payload.kind)
      if (name === undefined || description === undefined || (kind !== 'http-json' && kind !== 'shell-template')) {
        throw new Error('Forge create requires name, description, and kind (http-json|shell-template).')
      }
      const parameters = asRecord(payload.parameters) as Readonly<Record<string, ForgedToolParameter>>
      let spec: ForgedToolSpec
      if (kind === 'http-json' && isHttpJsonSpec(kind, payload.spec)) spec = payload.spec
      else if (kind === 'shell-template' && isShellTemplateSpec(kind, payload.spec)) spec = payload.spec
      else throw new Error(`Invalid ${kind} tool spec payload.`)
      return forge.forgeTool({ name, description, kind: kind as ForgedToolKind, parameters, spec })
    }

    if (action === 'forge.toggle') {
      const forge = this.kernel.require<NyxForgeService>('forge')
      const name = asString(payload.name)
      if (name === undefined) throw new Error('Forged tool name is required.')
      return forge.toggleTool(name, payload.enabled === true)
    }

    if (action === 'forge.delete') {
      const forge = this.kernel.require<NyxForgeService>('forge')
      const name = asString(payload.name)
      if (name === undefined) throw new Error('Forged tool name is required.')
      return { deleted: forge.deleteTool(name), name }
    }

    if (action === 'persona.update') {
      const memory = this.kernel.require<NyxMemoryService>('memory')
      const agentName = asString(payload.agentName)
      const ownerTitle = asString(payload.ownerTitle)
      const archetype = asString(payload.archetype)
      const mood = asString(payload.mood)
      const customCharter = typeof payload.customCharter === 'string' ? payload.customCharter : undefined
      const intimacyLevel = typeof payload.intimacyLevel === 'number' ? payload.intimacyLevel : undefined
      return memory.updatePersona({
        ...(agentName === undefined ? {} : { agentName }),
        ...(ownerTitle === undefined ? {} : { ownerTitle }),
        ...(archetype === undefined ? {} : { archetype: archetype as PersonaArchetype }),
        ...(mood === undefined ? {} : { mood: mood as PersonaMood }),
        ...(intimacyLevel === undefined ? {} : { intimacyLevel }),
        ...(customCharter === undefined ? {} : { customCharter }),
      })
    }

    if (action === 'avatar.update') {
      const memory = this.kernel.require<NyxMemoryService>('memory')
      const botId = asString(payload.botId)
      const shape = asString(payload.shape)
      const color = asString(payload.color)
      const expression = asString(payload.expression)
      const accessory = asString(payload.accessory)
      const label = typeof payload.label === 'string' ? payload.label : undefined
      const customImage = typeof payload.customImage === 'string' ? payload.customImage : undefined
      return memory.upsertBotAvatar({
        ...(botId === undefined ? {} : { botId }),
        ...(shape === undefined ? {} : { shape: shape as AvatarShapeId }),
        ...(color === undefined ? {} : { color: color as AvatarColorId }),
        ...(expression === undefined ? {} : { expression: expression as AvatarExpressionId }),
        ...(accessory === undefined ? {} : { accessory: accessory as AvatarAccessoryId }),
        ...(label === undefined ? {} : { label }),
        ...(customImage === undefined ? {} : { customImage }),
      })
    }

    if (action === 'avatar.delete') {
      const memory = this.kernel.require<NyxMemoryService>('memory')
      const botId = asString(payload.botId)
      if (botId === undefined) throw new Error('Avatar botId is required.')
      return { botId, deleted: memory.deleteBotAvatar(botId) }
    }

    if (action === 'mesh.register') {
      const mesh = this.kernel.require<NyxMeshService>('mesh')
      const id = asString(payload.id)
      const name = asString(payload.name)
      const kind = asString(payload.kind)
      const platform = asString(payload.platform)
      const endpoint = asString(payload.endpoint)
      if (!id || !name || !kind || !platform || !endpoint) {
        throw new Error('mesh.register requires id, name, kind, platform, and endpoint.')
      }
      const secretRef = asString(payload.secretRef)
      const capabilities = Array.isArray(payload.capabilities)
        ? payload.capabilities.filter((item): item is string => typeof item === 'string')
        : []
      return mesh.registerNode({
        id,
        name,
        kind: kind as MeshNodeKind,
        platform: platform as MeshPlatform,
        endpoint,
        ...(secretRef === undefined ? {} : { secretRef }),
        capabilities,
      })
    }

    if (action === 'mesh.remove') {
      const mesh = this.kernel.require<NyxMeshService>('mesh')
      const id = asString(payload.id)
      if (id === undefined) throw new Error('Mesh node id is required.')
      return { id, removed: mesh.removeNode(id) }
    }

    if (action === 'mesh.iot') {
      const mesh = this.kernel.require<NyxMeshService>('mesh')
      const mode = asString(payload.mode)
      if (mode !== 'list_states' && mode !== 'get_state' && mode !== 'call_service') {
        throw new Error('mesh.iot mode must be list_states, get_state, or call_service.')
      }
      const domain = asString(payload.domain)
      const service = asString(payload.service)
      const entityId = asString(payload.entityId)
      return mesh.controlIot({
        mode,
        ...(domain === undefined ? {} : { domain }),
        ...(service === undefined ? {} : { service }),
        ...(entityId === undefined ? {} : { entityId }),
        data: asRecord(payload.data),
      })
    }

    if (action === 'cortex.dream') {
      const cortex = this.kernel.require<NyxCortexService>('cortex')
      return cortex.runDreamCycle({ trigger: 'manual', notifyDigest: payload.notify === true })
    }

    if (action === 'router.setRole') {
      const router = this.kernel.require<NyxRouterService>('router')
      const rawRole = asString(payload.role)
      if (rawRole === undefined || !VALID_ROLES.has(rawRole)) {
        throw new Error(`Valid role (${MODEL_ROLE_IDS.join('|')}) is required.`)
      }
      const primaryRoute = asString(payload.primaryRoute)
      const fallbackRoute = asString(payload.fallbackRoute)
      const rawPriority = asString(payload.priority)
      const priority = rawPriority !== undefined && VALID_PRIORITIES.has(rawPriority as RoutingPriority)
        ? rawPriority as RoutingPriority
        : undefined
      return router.setRoleRoute(rawRole as ModelRoleId, {
        ...(primaryRoute === undefined ? {} : { primaryRoute }),
        ...(fallbackRoute === undefined ? {} : { fallbackRoute }),
        ...(priority === undefined ? {} : { priority }),
      })
    }

    if (action === 'router.cooldown') {
      const router = this.kernel.require<NyxRouterService>('router')
      const providerOrRoute = asString(payload.providerOrRoute)
      if (providerOrRoute === undefined) throw new Error('providerOrRoute is required.')
      const durationMs = typeof payload.durationMs === 'number' ? payload.durationMs : undefined
      const reason = asString(payload.reason)
      return router.markRouteCooldown(providerOrRoute, durationMs, reason)
    }

    if (action === 'router.clearCooldown') {
      const router = this.kernel.require<NyxRouterService>('router')
      const providerOrRoute = asString(payload.providerOrRoute)
      if (providerOrRoute === undefined) throw new Error('providerOrRoute is required.')
      return { providerOrRoute, cleared: router.clearRouteCooldown(providerOrRoute) }
    }

    if (action === 'models.syncLive') {
      const llm = this.kernel.require<NyxLlmService>('llm')
      const providerId = asString(payload.providerId)
      if (providerId === undefined) throw new Error('providerId is required.')
      return llm.discoverProviderModels(providerId, { force: true })
    }

    if (action === 'router.applyProfile') {
      const router = this.kernel.require<NyxRouterService>('router')
      const profileId = asString(payload.profileId)
      if (profileId === undefined) throw new Error('profileId is required.')
      return router.applyRoutingProfile(profileId)
    }

    if (action === 'router.saveProfile') {
      const router = this.kernel.require<NyxRouterService>('router')
      const name = asString(payload.name)
      if (name === undefined) throw new Error('Profile name is required.')
      const id = asString(payload.id)
      const description = asString(payload.description)
      return router.saveCurrentRoutingProfile({
        ...(id === undefined ? {} : { id }),
        name,
        ...(description === undefined ? {} : { description }),
      })
    }

    if (action === 'router.deleteProfile') {
      const router = this.kernel.require<NyxRouterService>('router')
      const profileId = asString(payload.profileId)
      if (profileId === undefined) throw new Error('profileId is required.')
      return { profileId, deleted: router.deleteRoutingProfile(profileId) }
    }

    if (action === 'router.upsertProvider') {
      const router = this.kernel.require<NyxRouterService>('router')
      const id = asString(payload.id)
      const name = asString(payload.name) ?? id
      const baseUrl = asString(payload.baseUrl)
      if (!id || !name || !baseUrl) throw new Error('id, name, and baseUrl are required.')
      const rawProto = asString(payload.protocol)
      const protocol: ProviderProtocol = rawProto === 'anthropic' || rawProto === 'gemini' ? rawProto : 'openai'
      const apiKeyEnv = asString(payload.apiKeyEnv)
      const models = Array.isArray(payload.models) ? payload.models.map(String) : []
      return router.upsertCustomProvider({
        id,
        name,
        protocol,
        baseUrl,
        ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
        models,
        flatRatePlan: payload.flatRatePlan === true,
      })
    }

    if (action === 'router.removeProvider') {
      const router = this.kernel.require<NyxRouterService>('router')
      const id = asString(payload.id)
      if (id === undefined) throw new Error('Provider id is required.')
      return { id, removed: router.removeCustomProvider(id) }
    }

    if (action === 'skydive.start') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const goal = asString(payload.goal)
      if (goal === undefined) throw new Error('Skydive goal is required.')
      const rawSurface = asString(payload.surface)
      const surface: SkydiveSurface | undefined = rawSurface === 'pc-desktop' || rawSurface === 'vps-browser-vault'
        ? rawSurface
        : undefined
      const rawMode = asString(payload.mode)
      const mode: SkydiveMode | undefined = rawMode === 'guide' || rawMode === 'dry-run' || rawMode === 'paced' || rawMode === 'turbo'
        ? rawMode
        : undefined
      const preActionGraceMs = typeof payload.preActionGraceMs === 'number' ? payload.preActionGraceMs : undefined
      return skydive.startSession({
        goal,
        ...(surface === undefined ? {} : { surface }),
        ...(mode === undefined ? {} : { mode }),
        ...(preActionGraceMs === undefined ? {} : { preActionGraceMs }),
      })
    }

    if (action === 'skydive.mode') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const rawMode = asString(payload.mode)
      if (rawMode !== 'guide' && rawMode !== 'dry-run' && rawMode !== 'paced' && rawMode !== 'turbo') {
        throw new Error('mode must be guide, dry-run, paced, or turbo.')
      }
      return skydive.setMode(rawMode)
    }

    if (action === 'skydive.pause') return this.kernel.require<NyxSkydiveService>('skydive').pause()
    if (action === 'skydive.resume') return this.kernel.require<NyxSkydiveService>('skydive').resume()

    if (action === 'skydive.frame') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const cursorX = typeof payload.cursorX === 'number' ? payload.cursorX : undefined
      const cursorY = typeof payload.cursorY === 'number' ? payload.cursorY : undefined
      const imageBase64 = typeof payload.imageBase64 === 'string' && payload.imageBase64.length > 0 ? payload.imageBase64 : undefined
      const mimeType = asString(payload.mimeType)
      return skydive.ingestFrame({
        windowTitle: asString(payload.windowTitle) ?? 'Screen',
        width: typeof payload.width === 'number' ? payload.width : 1920,
        height: typeof payload.height === 'number' ? payload.height : 1080,
        digest: asString(payload.digest) ?? String(Date.now()),
        summary: typeof payload.summary === 'string' ? payload.summary : '',
        ...(cursorX === undefined ? {} : { cursorX }),
        ...(cursorY === undefined ? {} : { cursorY }),
        ...(imageBase64 === undefined ? {} : { imageBase64 }),
        ...(mimeType === undefined ? {} : { mimeType }),
      })
    }

    if (action === 'skydive.utterance') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const transcript = asString(payload.transcript)
      if (transcript === undefined) throw new Error('transcript is required.')
      return skydive.ingestUtterance({ transcript, isFinal: payload.isFinal !== false })
    }

    if (action === 'skydive.humanInput') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const rawKind = asString(payload.kind)
      const kind: 'mouse-move' | 'mouse-click' | 'keydown' = rawKind === 'mouse-click' || rawKind === 'keydown'
        ? rawKind
        : 'mouse-move'
      return skydive.reportHumanInput({ kind, doubleEscape: payload.doubleEscape === true })
    }

    if (action === 'skydive.annotate') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const rawKind = asString(payload.kind)
      const validKinds = new Set<SkydiveHudKind>(['pointer', 'highlight-box', 'arrow', 'step-badge', 'note'])
      if (rawKind === undefined || !validKinds.has(rawKind as SkydiveHudKind)) {
        throw new Error('Valid HUD kind is required.')
      }
      const width = typeof payload.width === 'number' ? payload.width : undefined
      const height = typeof payload.height === 'number' ? payload.height : undefined
      const toX = typeof payload.toX === 'number' ? payload.toX : undefined
      const toY = typeof payload.toY === 'number' ? payload.toY : undefined
      const color = asString(payload.color)
      return skydive.annotateHud({
        kind: rawKind as SkydiveHudKind,
        label: asString(payload.label) ?? '',
        x: typeof payload.x === 'number' ? payload.x : 0,
        y: typeof payload.y === 'number' ? payload.y : 0,
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
        ...(toX === undefined ? {} : { toX }),
        ...(toY === undefined ? {} : { toY }),
        ...(color === undefined ? {} : { color }),
      })
    }

    if (action === 'skydive.clearHud') {
      this.kernel.require<NyxSkydiveService>('skydive').clearAnnotations()
      return { cleared: true }
    }

    if (action === 'skydive.propose') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const rawAct = asString(payload.action)
      const validActs = new Set<SkydiveGuiActionKind>([
        'click', 'double_click', 'right_click', 'drag', 'type', 'hotkey', 'scroll', 'wait',
      ])
      if (rawAct === undefined || !validActs.has(rawAct as SkydiveGuiActionKind)) {
        throw new Error('Valid GUI action kind is required.')
      }
      const targetLabel = asString(payload.targetLabel)
      if (targetLabel === undefined) throw new Error('targetLabel is required.')
      const x = typeof payload.x === 'number' ? payload.x : undefined
      const y = typeof payload.y === 'number' ? payload.y : undefined
      const text = typeof payload.text === 'string' ? payload.text : undefined
      const hotkey = asString(payload.hotkey)
      const windowTitle = asString(payload.windowTitle)
      return skydive.proposeAction({
        action: rawAct as SkydiveGuiActionKind,
        targetLabel,
        ...(x === undefined ? {} : { x }),
        ...(y === undefined ? {} : { y }),
        ...(text === undefined ? {} : { text }),
        ...(hotkey === undefined ? {} : { hotkey }),
        ...(windowTitle === undefined ? {} : { windowTitle }),
      })
    }

    if (action === 'skydive.confirm') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const actionId = asString(payload.actionId)
      if (actionId === undefined) throw new Error('actionId is required.')
      return { confirmed: skydive.confirmAction(actionId) ?? null }
    }

    if (action === 'skydive.veto') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const actionId = asString(payload.actionId)
      if (actionId === undefined) throw new Error('actionId is required.')
      return { vetoed: skydive.vetoAction(actionId, asString(payload.reason)) ?? null }
    }

    if (action === 'skydive.stop') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const rawTrigger = asString(payload.trigger)
      const trigger: 'double-escape' | 'voice-stop' | 'console-button' | 'sentinel' =
        rawTrigger === 'double-escape' || rawTrigger === 'voice-stop' || rawTrigger === 'sentinel'
          ? rawTrigger
          : 'console-button'
      return skydive.emergencyStop(trigger)
    }

    if (action === 'draft.decide') {
      const forge = this.kernel.require<NyxForgeService>('forge')
      const id = asString(payload.id)
      const decision = payload.decision === 'approve' ? 'approve' : 'reject'
      if (id === undefined) throw new Error('draft id is required.')
      const editedPayloadJson = asString(payload.editedPayloadJson)
      return forge.decideDraft({
        id,
        decision,
        ...(editedPayloadJson === undefined ? {} : { editedPayloadJson }),
        actor: 'web-cockpit',
      })
    }

    if (action === 'mcp.connect') {
      const forge = this.kernel.require<NyxForgeService>('forge')
      const name = asString(payload.name)
      const transport = payload.transport === 'http' ? 'http' : 'stdio'
      if (name === undefined) throw new Error('MCP server name is required.')
      return forge.connectMcpServer({ name, transport, config: asRecord(payload.config) as McpServerConfig })
    }

    if (action === 'mcp.remove') {
      const forge = this.kernel.require<NyxForgeService>('forge')
      const name = asString(payload.name)
      if (name === undefined) throw new Error('MCP server name is required.')
      return { removed: forge.removeMcpServer(name) }
    }

    if (action === 'teammate.create') {
      const agent = this.kernel.require<NyxAgentService>('agent')
      const name = asString(payload.name)
      const rawRole = asString(payload.role) ?? 'coordinator'
      if (name === undefined) throw new Error('Teammate name is required.')
      return agent.upsertTeammate({
        name,
        role: (VALID_ROLES.has(rawRole) ? rawRole : 'coordinator') as ModelRoleId,
        personaPrompt: typeof payload.personaPrompt === 'string' ? payload.personaPrompt : '',
        ...(Array.isArray(payload.allowedTools) ? { allowedTools: payload.allowedTools.map(String) } : {}),
        ...(Array.isArray(payload.handoffTargets) ? { handoffTargets: payload.handoffTargets.map(String) } : {}),
        ...(typeof payload.dailyBudgetUsd === 'number' ? { dailyBudgetUsd: payload.dailyBudgetUsd } : {}),
      })
    }

    if (action === 'teammate.groupChat') {
      const agent = this.kernel.require<NyxAgentService>('agent')
      const topic = asString(payload.topic)
      const teammateIds = Array.isArray(payload.teammateIds) ? payload.teammateIds.map(String) : []
      if (topic === undefined || teammateIds.length === 0) throw new Error('topic and teammateIds are required.')
      return agent.runTeammateGroupChat({
        teammateIds,
        topic,
        rounds: typeof payload.rounds === 'number' ? payload.rounds : 1,
      })
    }

    if (action === 'skill.decideDiff') {
      const agent = this.kernel.require<NyxAgentService>('agent')
      const diffId = asString(payload.diffId)
      if (diffId === undefined) throw new Error('diffId is required.')
      return agent.decideSkillDiff(diffId, payload.decision === 'approve' ? 'approve' : 'reject') ?? null
    }

    if (action === 'mission.autopilot') {
      const missions = this.kernel.require<NyxMissionsService>('missions')
      return missions.runAutopilotStep(asString(payload.missionId))
    }

    if (action === 'mcp.sync') {
      const forge = this.kernel.require<NyxForgeService>('forge')
      const name = asString(payload.name)
      if (name === undefined) throw new Error('MCP server name is required.')
      return forge.syncMcpServer(name)
    }

    if (action === 'teammate.delete') {
      const agent = this.kernel.require<NyxAgentService>('agent')
      const id = asString(payload.id)
      if (id === undefined) throw new Error('Teammate id is required.')
      return { id, deleted: agent.deleteTeammate(id) }
    }

    if (action === 'cortex.selfHeal') {
      const cortex = this.kernel.require<NyxCortexService>('cortex')
      return cortex.runSelfHeal()
    }

    if (action === 'vault.set') {
      const vault = this.kernel.require<CredentialsVault>('vault')
      const key = asString(payload.key)
      const value = typeof payload.value === 'string' ? payload.value : ''
      if (key === undefined || value.length === 0) throw new Error('Secret key and non-empty value are required.')
      vault.setSecret(key, value)
      return { saved: true, key }
    }

    if (action === 'vault.delete') {
      const vault = this.kernel.require<CredentialsVault>('vault')
      const key = asString(payload.key)
      if (key === undefined) throw new Error('Secret key is required.')
      return { deleted: vault.deleteSecret(key), key }
    }

    if (action === 'a2a.cancel') {
      const mesh = this.kernel.require<NyxMeshService>('mesh')
      const taskId = asString(payload.taskId)
      if (taskId === undefined) throw new Error('taskId is required.')
      return { task: mesh.cancelA2ATask(taskId) ?? null }
    }

    if (action === 'mesh.createPairCode') {
      const mesh = this.kernel.require<NyxMeshService>('mesh')
      const ttlMs = typeof payload.ttlMs === 'number' ? payload.ttlMs : 600_000
      return mesh.createPairingCode(ttlMs)
    }

    if (action.startsWith('oauth.') && !this.kernel.require<NyxLlmService>('llm').allowPlanSignIn) {
      throw new Error('Plan sign-in is off, so models use API keys only. Set NYX_ALLOW_PLAN_SIGN_IN=true and restart to turn it on.')
    }

    if (action === 'oauth.copilotStart') {
      const llm = this.kernel.require<NyxLlmService>('llm')
      return llm.oauth.startCopilotDeviceFlow()
    }

    if (action === 'oauth.copilotPoll') {
      const llm = this.kernel.require<NyxLlmService>('llm')
      const flowId = asString(payload.flowId)
      if (flowId === undefined) throw new Error('flowId is required.')
      return llm.oauth.pollCopilotDeviceFlow(flowId, this.kernelRef?.get<CredentialsVault>('vault'))
    }

    if (action === 'oauth.pkceStart') {
      const llm = this.kernel.require<NyxLlmService>('llm')
      const providerId = asString(payload.providerId)
      const clientId = asString(payload.clientId)
      const redirectUri = asString(payload.redirectUri)
      if (!providerId || !clientId || !redirectUri) {
        throw new Error('oauth.pkceStart requires providerId, clientId, and redirectUri.')
      }
      const clientSecret = asString(payload.clientSecret)
      const scopes = asString(payload.scopes)
      const authorizeUrl = asString(payload.authorizeUrl)
      const tokenUrl = asString(payload.tokenUrl)
      return llm.oauth.startPkceFlow({
        providerId,
        clientId,
        redirectUri,
        ...(clientSecret === undefined ? {} : { clientSecret }),
        ...(scopes === undefined ? {} : { scopes }),
        ...(authorizeUrl === undefined ? {} : { authorizeUrl }),
        ...(tokenUrl === undefined ? {} : { tokenUrl }),
      })
    }

    if (action === 'oauth.pkceComplete') {
      const llm = this.kernel.require<NyxLlmService>('llm')
      const state = asString(payload.state)
      const code = asString(payload.code)
      if (!state || !code) throw new Error('state and code are required.')
      return llm.oauth.completePkceFlow({ state, code }, this.kernelRef?.get<CredentialsVault>('vault'))
    }

    if (action === 'oauth.saveRefresh') {
      const llm = this.kernel.require<NyxLlmService>('llm')
      const providerId = asString(payload.providerId)
      const refreshToken = asString(payload.refreshToken)
      const clientId = asString(payload.clientId)
      if (!providerId || !refreshToken || !clientId) {
        throw new Error('providerId, refreshToken, and clientId are required.')
      }
      const clientSecret = asString(payload.clientSecret)
      const tokenUrl = asString(payload.tokenUrl)
      return llm.oauth.saveRefreshCredentials({
        providerId,
        refreshToken,
        clientId,
        ...(clientSecret === undefined ? {} : { clientSecret }),
        ...(tokenUrl === undefined ? {} : { tokenUrl }),
      }, this.kernelRef?.get<CredentialsVault>('vault'))
    }

    if (action === 'skill.install') {
      const agent = this.kernel.require<NyxAgentService>('agent')
      const name = asString(payload.name)
      const content = typeof payload.content === 'string' ? payload.content.trim() : ''
      if (!name || !content) throw new Error('Skill name and content are required.')
      return agent.crystallizeSkill({
        name,
        description: asString(payload.description) ?? `Installed playbook: ${name}`,
        triggers: Array.isArray(payload.triggers) ? payload.triggers.map(String) : [name],
        stepsMarkdown: content,
        actor: 'marketplace',
        requireDiffApproval: false,
      })
    }

    if (action === 'bot.importBundle') {
      const agent = this.kernel.require<NyxAgentService>('agent')
      const memory = this.kernelRef?.get<NyxMemoryService>('memory')
      const bundle = asRecord(payload.bundle)
      const name = asString(bundle.name)
      if (!name) throw new Error('Bundle must include a bot name.')
      const rawRole = asString(bundle.role) ?? 'companion'
      const tm = agent.upsertTeammate({
        name,
        role: (VALID_ROLES.has(rawRole) ? rawRole : 'companion') as ModelRoleId,
        personaPrompt: typeof bundle.personaPrompt === 'string' ? bundle.personaPrompt : '',
        ...(Array.isArray(bundle.allowedTools) ? { allowedTools: bundle.allowedTools.map(String) } : {}),
        ...(typeof bundle.dailyBudgetUsd === 'number' ? { dailyBudgetUsd: bundle.dailyBudgetUsd } : {}),
      })
      const av = asRecord(bundle.avatar)
      if (memory !== undefined && Object.keys(av).length > 0) {
        const shape = asString(av.shape)
        const color = asString(av.color)
        const expression = asString(av.expression)
        const accessory = asString(av.accessory)
        const label = typeof av.label === 'string' ? av.label : name
        memory.upsertBotAvatar({
          botId: tm.id,
          ...(shape === undefined ? {} : { shape: shape as AvatarShapeId }),
          ...(color === undefined ? {} : { color: color as AvatarColorId }),
          ...(expression === undefined ? {} : { expression: expression as AvatarExpressionId }),
          ...(accessory === undefined ? {} : { accessory: accessory as AvatarAccessoryId }),
          label,
        })
      }
      return { id: tm.id, name: tm.name, role: tm.role }
    }

    if (action === 'kb.ingest') {
      const memory = this.kernel.require<NyxMemoryService>('memory')
      const filename = asString(payload.filename) ?? 'document.txt'
      const mimeType = asString(payload.mimeType) ?? 'application/octet-stream'
      const dataBase64 = typeof payload.dataBase64 === 'string' ? payload.dataBase64 : ''
      if (!dataBase64) throw new Error('dataBase64 is required.')
      const buf = Buffer.from(dataBase64, 'base64')
      if (buf.byteLength > 6_291_456) throw new Error('Document exceeds 6 MB limit.')
      let text = ''
      let documentKind = 'text'
      if (isBinaryDocument(filename, buf.subarray(0, 8)) || isBinaryDocument(mimeType)) {
        const extracted = extractDocumentText(buf, filename)
        text = extracted.text
        documentKind = extracted.kind
      } else {
        text = buf.toString('utf8')
      }
      const clean = text.trim()
      if (!clean) throw new Error(`No readable text extracted from ${filename}.`)
      const chunkSize = 1500
      const maxChunks = 12
      const chunks: string[] = []
      for (let i = 0; i < clean.length && chunks.length < maxChunks; i += chunkSize) {
        chunks.push(clean.slice(i, i + chunkSize))
      }
      const slug = filename.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 48)
      for (let i = 0; i < chunks.length; i += 1) {
        memory.remember({
          key: `kb:${slug}:${i + 1}`,
          category: 'knowledge',
          content: `[KB ${filename} #${i + 1}/${chunks.length}]\n${chunks[i]}`,
          pinned: false,
          source: 'kb-ingest',
        })
      }
      return { filename, documentKind, chars: clean.length, chunksStored: chunks.length }
    }

    if (action === 'skydive.visionStep') {
      const skydive = this.kernel.require<NyxSkydiveService>('skydive')
      const prompt = asString(payload.prompt)
      return skydive.runVisionStep(prompt)
    }

    throw new Error(`Unsupported console action "${action}".`)
  }
}
