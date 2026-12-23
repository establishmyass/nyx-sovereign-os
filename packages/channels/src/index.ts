/**
 * @nyx-os/channels — Discord, Slack, Email, native Telegram Bot bridge,
 * HMAC inbound webhooks (`/nyx/webhooks/inbound`, `/sovereign/webhooks/inbound`),
 * and GitHub HMAC-SHA256 webhook receiver (`/webhooks/github`).
 * @module @nyx-os/channels
 */

import { mkdirSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  BaseNyxService,
  defineTool,
  readBoundedBody,
  verifyHmacOrBearer,
  writeJson,
  type CredentialsVault,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type ToolRegistry,
} from '@nyx-os/kernel'
import type { NyxPulseService } from '@nyx-os/pulse'
import { sendDiscord, sendEmail, sendSlack, verifyInboundAuth } from './senders.ts'
import { TelegramBotBridge, parseTelegramAllowlist, type TelegramBridgeHooks } from './telegram.ts'
import type {
  ChannelSendInput,
  ChannelSendResult,
  ChannelStatusItem,
  InboundInboxRecord,
  InboundUrgency,
  OutboundChannelKind,
} from './types.ts'

export type * from './types.ts'
export { computeWebhookSignature, sendDiscord, sendEmail, sendSlack, verifyInboundAuth } from './senders.ts'
export {
  TelegramBotBridge,
  parseTelegramAllowlist,
  type TelegramBridgeHooks,
  type TelegramBridgeOptions,
  type TelegramUpdate,
} from './telegram.ts'

const VALID_URGENCIES = new Set<InboundUrgency>(['low', 'normal', 'high', 'critical'])

function normalizeUrgency(value: unknown): InboundUrgency {
  return typeof value === 'string' && VALID_URGENCIES.has(value as InboundUrgency)
    ? value as InboundUrgency
    : 'normal'
}

function readInboxRow(raw: object): InboundInboxRecord {
  const row = raw as Record<string, unknown>
  return {
    id: typeof row.id === 'number' ? row.id : 0,
    source: typeof row.source === 'string' ? row.source : 'webhook',
    title: typeof row.title === 'string' ? row.title : '',
    body: typeof row.body === 'string' ? row.body : '',
    urgency: normalizeUrgency(row.urgency),
    payloadJson: typeof row.payload_json === 'string' ? row.payload_json : '{}',
    receivedAt: typeof row.received_at === 'number' ? row.received_at : 0,
  }
}

function firstHeader(value: string | readonly string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

export interface NyxChannelsOptions {
  readonly dbPath?: string
  readonly inboundSecretRef?: string
  readonly githubWebhookSecretRef?: string
  readonly telegramTokenRef?: string
  readonly telegramAllowedUsersRef?: string
  readonly discordWebhookRef?: string
  readonly discordBotTokenRef?: string
  readonly discordDefaultChannelId?: string
  readonly slackWebhookRef?: string
  readonly slackBotTokenRef?: string
  readonly slackDefaultChannel?: string
  readonly emailApiUrlRef?: string
  readonly emailApiKeyRef?: string
  readonly emailFromAddress?: string
  readonly emailDefaultTo?: string
  readonly maxBodyBytes?: number
  readonly timeoutMs?: number
  readonly registerTools?: boolean
  readonly enableTelegramPolling?: boolean
}

export class NyxChannelsService extends BaseNyxService {
  private readonly opts: NyxChannelsOptions
  private readonly disposers: Disposer[] = []
  private dbInstance: DatabaseSync | undefined
  private telegramBridge: TelegramBotBridge | undefined
  private telegramHooks: TelegramBridgeHooks = {}

  constructor(options: NyxChannelsOptions = {}) {
    super('channels')
    this.opts = options
  }

  get telegram(): TelegramBotBridge | undefined {
    return this.telegramBridge
  }

  setTelegramHooks(hooks: TelegramBridgeHooks): void {
    this.telegramHooks = { ...this.telegramHooks, ...hooks }
    this.telegramBridge?.setHooks(this.telegramHooks)
  }

  private get db(): DatabaseSync {
    if (this.dbInstance === undefined) {
      throw new Error('NyxChannelsService has not been started.')
    }
    return this.dbInstance
  }

  private resolveSecret(refName: string): string | undefined {
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    return vault !== undefined ? vault.resolve(refName) : process.env[refName]
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    const dbPath = this.opts.dbPath ?? ':memory:'
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE IF NOT EXISTS inbound_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal',
        payload_json TEXT NOT NULL,
        received_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inbound_inbox_received ON inbound_inbox(received_at DESC);
    `)
    this.dbInstance = db

    const http = kernel.get<NyxHttpServer>('http')
    if (http !== undefined) {
      for (const routePath of ['/nyx/webhooks/inbound', '/sovereign/webhooks/inbound']) {
        this.disposers.push(http.register({
          kind: 'exact',
          method: 'POST',
          path: routePath,
          auth: 'anonymous',
          handler: async (req, res) => {
            await this.handleInboundWebhook(req, res)
          },
        }))
      }
      this.disposers.push(http.register({
        kind: 'exact',
        method: 'POST',
        path: '/webhooks/github',
        auth: 'anonymous',
        handler: async (req, res) => {
          await this.handleGitHubWebhook(req, res)
        },
      }))
    }

    const pulse = kernel.get<NyxPulseService>('pulse')
    if (pulse !== undefined) {
      this.disposers.push(pulse.registerPushHook(async (msg) => {
        if (this.telegramBridge !== undefined && this.telegramBridge.isRunning()) {
          await this.telegramBridge.broadcast(`[${msg.urgency.toUpperCase()}] ${msg.title}\n${msg.body}`)
        }
      }))
    }

    const tgToken = this.resolveSecret(this.opts.telegramTokenRef ?? 'TELEGRAM_BOT_TOKEN')
    const tgUsers = parseTelegramAllowlist(
      this.resolveSecret(this.opts.telegramAllowedUsersRef ?? 'TELEGRAM_ALLOWED_USER_IDS'),
    )
    if (tgToken && tgUsers.length > 0 && this.opts.enableTelegramPolling !== false) {
      this.telegramBridge = new TelegramBotBridge({
        token: tgToken,
        allowedUserIds: tgUsers,
        hooks: this.telegramHooks,
      })
      this.telegramBridge.start()
    }

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'channel_send',
            description: 'Send a message to the owner or a configured target over Discord, Slack, or Email.',
            parameters: {
              channel: { type: 'string', required: true, enum: ['discord', 'slack', 'email'] },
              text: { type: 'string', required: true },
              subject: { type: 'string' },
              to: { type: 'string' },
              targetId: { type: 'string' },
            },
            execute: async (args, callCtx) => this.send({
              channel: args.channel as OutboundChannelKind,
              text: String(args.text ?? ''),
              ...(typeof args.subject === 'string' ? { subject: args.subject } : {}),
              ...(typeof args.to === 'string' ? { to: args.to } : {}),
              ...(typeof args.targetId === 'string' ? { targetId: args.targetId } : {}),
            }, callCtx.signal),
          })),
          tools.register(defineTool({
            name: 'channel_list',
            description: 'Check which outbound channels (Discord, Slack, Email, Telegram) are configured without exposing credentials.',
            parameters: {},
            execute: async () => ({ channels: await this.listChannels() }),
          })),
          tools.register(defineTool({
            name: 'channel_inbox',
            description: 'List recent HMAC-verified inbound webhook and GitHub events received by Nyx OS.',
            parameters: { limit: { type: 'integer' } },
            execute: args => ({ items: this.listInbox(typeof args.limit === 'number' ? args.limit : 20) }),
          })),
        )
      }
    }
  }

  override async stop(): Promise<void> {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    if (this.telegramBridge !== undefined) {
      await this.telegramBridge.stop()
      this.telegramBridge = undefined
    }
    this.dbInstance?.close()
    this.dbInstance = undefined
    await super.stop()
  }

  private recordInbox(source: string, title: string, body: string, urgency: InboundUrgency, rawBody: Buffer): number {
    const info = this.db.prepare(`
      INSERT INTO inbound_inbox (source, title, body, urgency, payload_json, received_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(source, title, body, urgency, rawBody.toString('utf8'), Date.now())
    return Number(info.lastInsertRowid)
  }

  private async handleInboundWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawBody = await readBoundedBody(req, this.opts.maxBodyBytes ?? 65_536)
    if (rawBody === undefined) {
      writeJson(res, 413, { ok: false, error: 'payload_too_large' })
      return
    }
    const secret = this.resolveSecret(this.opts.inboundSecretRef ?? 'SOVEREIGN_INBOUND_SECRET')
    const sig = firstHeader(req.headers['x-nyx-signature']) ?? firstHeader(req.headers['x-sovereign-signature'])
    const auth = firstHeader(req.headers.authorization)
    const ok = verifyHmacOrBearer(secret, rawBody, sig, auth) || verifyInboundAuth(secret, rawBody, sig, auth)
    if (!ok) {
      writeJson(res, 401, { ok: false, error: 'unauthorized' })
      return
    }

    let parsed: Record<string, unknown> = {}
    if (rawBody.byteLength > 0) {
      try {
        const candidate: unknown = JSON.parse(rawBody.toString('utf8'))
        parsed = typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)
          ? candidate as Record<string, unknown>
          : { data: candidate }
      } catch {
        writeJson(res, 400, { ok: false, error: 'invalid_json' })
        return
      }
    }

    const source = typeof parsed.source === 'string' && parsed.source.trim().length > 0
      ? parsed.source.trim().slice(0, 80)
      : 'webhook'
    const title = typeof parsed.title === 'string' && parsed.title.trim().length > 0
      ? parsed.title.trim().slice(0, 200)
      : `Inbound event from ${source}`
    const body = typeof parsed.body === 'string'
      ? parsed.body.slice(0, 4000)
      : typeof parsed.message === 'string'
        ? parsed.message.slice(0, 4000)
        : JSON.stringify(parsed).slice(0, 4000)
    const urgency = normalizeUrgency(parsed.urgency)
    const id = this.recordInbox(source, title, body, urgency, rawBody)

    if (urgency === 'high' || urgency === 'critical') {
      const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
      if (pulse !== undefined) {
        await pulse.notify({ title: `[${source}] ${title}`, body, urgency, source: `inbound:${source}` })
      }
    }

    writeJson(res, 200, { ok: true, id, urgency })
  }

  private async handleGitHubWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawBody = await readBoundedBody(req, this.opts.maxBodyBytes ?? 131_072)
    if (rawBody === undefined) {
      writeJson(res, 413, { ok: false, error: 'payload_too_large' })
      return
    }
    const secret = this.resolveSecret(this.opts.githubWebhookSecretRef ?? 'GITHUB_WEBHOOK_SECRET')
    const sig = firstHeader(req.headers['x-hub-signature-256'])
    if (!verifyHmacOrBearer(secret, rawBody, sig, undefined)) {
      writeJson(res, 401, { ok: false, error: 'invalid_github_signature' })
      return
    }
    let payload: Record<string, unknown> = {}
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid_json' })
      return
    }
    const event = firstHeader(req.headers['x-github-event']) ?? 'event'
    const repoObj = typeof payload.repository === 'object' && payload.repository !== null
      ? payload.repository as Record<string, unknown>
      : {}
    const repo = typeof repoObj.full_name === 'string' ? repoObj.full_name : 'github'
    const action = typeof payload.action === 'string' ? payload.action : ''
    const title = `GitHub ${event}${action ? `:${action}` : ''} on ${repo}`
    const urgency: InboundUrgency = event === 'workflow_run' && payload.action === 'completed'
      ? 'high'
      : 'normal'
    const id = this.recordInbox('github', title, JSON.stringify(payload).slice(0, 4000), urgency, rawBody)
    if (urgency === 'high') {
      const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
      if (pulse !== undefined) {
        await pulse.notify({ title, body: `Received ${event} webhook from ${repo}`, urgency, source: 'github' })
      }
    }
    writeJson(res, 200, { ok: true, id, event, repo })
  }

  async send(input: ChannelSendInput, signal?: AbortSignal): Promise<ChannelSendResult> {
    const timeoutMs = this.opts.timeoutMs ?? 15_000
    if (input.channel === 'discord') {
      return sendDiscord({
        webhookUrl: this.resolveSecret(this.opts.discordWebhookRef ?? 'DISCORD_WEBHOOK_URL'),
        botToken: this.resolveSecret(this.opts.discordBotTokenRef ?? 'DISCORD_BOT_TOKEN'),
        channelId: input.targetId ?? this.opts.discordDefaultChannelId,
        text: input.text,
        timeoutMs,
        signal,
      })
    }
    if (input.channel === 'slack') {
      return sendSlack({
        webhookUrl: this.resolveSecret(this.opts.slackWebhookRef ?? 'SLACK_WEBHOOK_URL'),
        botToken: this.resolveSecret(this.opts.slackBotTokenRef ?? 'SLACK_BOT_TOKEN'),
        channel: input.targetId ?? this.opts.slackDefaultChannel,
        text: input.text,
        timeoutMs,
        signal,
      })
    }
    return sendEmail({
      apiUrl: this.resolveSecret(this.opts.emailApiUrlRef ?? 'EMAIL_API_URL'),
      apiKey: this.resolveSecret(this.opts.emailApiKeyRef ?? 'EMAIL_API_KEY'),
      fromAddress: this.opts.emailFromAddress ?? process.env.EMAIL_FROM_ADDRESS,
      to: input.to ?? this.opts.emailDefaultTo ?? process.env.EMAIL_DEFAULT_TO,
      subject: input.subject ?? 'Nyx OS Notification',
      text: input.text,
      timeoutMs,
      signal,
    })
  }

  async listChannels(): Promise<ChannelStatusItem[]> {
    const discordHook = this.resolveSecret(this.opts.discordWebhookRef ?? 'DISCORD_WEBHOOK_URL')
    const discordToken = this.resolveSecret(this.opts.discordBotTokenRef ?? 'DISCORD_BOT_TOKEN')
    const slackHook = this.resolveSecret(this.opts.slackWebhookRef ?? 'SLACK_WEBHOOK_URL')
    const slackToken = this.resolveSecret(this.opts.slackBotTokenRef ?? 'SLACK_BOT_TOKEN')
    const emailKey = this.resolveSecret(this.opts.emailApiKeyRef ?? 'EMAIL_API_KEY')
    const emailFrom = this.opts.emailFromAddress ?? process.env.EMAIL_FROM_ADDRESS
    return [
      {
        channel: 'discord',
        configured: Boolean(discordHook || (discordToken && this.opts.discordDefaultChannelId)),
        mode: discordHook ? 'webhook' : (discordToken ? 'bot-api' : 'unconfigured'),
      },
      {
        channel: 'slack',
        configured: Boolean(slackHook || (slackToken && this.opts.slackDefaultChannel)),
        mode: slackHook ? 'webhook' : (slackToken ? 'bot-api' : 'unconfigured'),
      },
      {
        channel: 'email',
        configured: Boolean(emailKey && emailFrom),
        mode: emailKey ? 'resend-api' : 'unconfigured',
      },
    ]
  }

  listInbox(limit: number = 20): InboundInboxRecord[] {
    const clamped = Math.max(1, Math.min(100, Math.floor(limit)))
    const rows = this.db.prepare('SELECT * FROM inbound_inbox ORDER BY id DESC LIMIT ?').all(clamped)
    return rows.map(readInboxRow)
  }
}
