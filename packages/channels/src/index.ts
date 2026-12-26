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
  offerAbility,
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
import {
  BlockedSenderLog,
  parseAllowlist,
  type BlockedSender,
  type ChannelAccessStatus,
  type InboundChatChannel,
} from './access.ts'
import {
  DiscordGatewayBridge,
  type DiscordInboundMessage,
} from './discord-gateway.ts'
import {
  FeishuWsBridge,
  handleFeishuWebhookPayload,
  sendFeishu,
  type FeishuInboundMessage,
  type FeishuWebhookOutcome,
} from './feishu.ts'
import { sendDiscord, sendEmail, sendSlack, verifyInboundAuth } from './senders.ts'
import {
  parseSlackInboundEvent,
  postSlackThreadReply,
  verifySlackSignature,
  type SlackInboundEvent,
} from './slack-events.ts'
import { TelegramBotBridge, parseTelegramAllowlist, type TelegramBridgeHooks } from './telegram.ts'
import { TelegramPairing } from './telegram-pairing.ts'
import {
  extractWhatsAppMessages,
  parseWhatsAppAllowlist,
  sendWhatsAppText,
  verifyWhatsAppSignature,
  type WhatsAppInboundMessage,
} from './whatsapp.ts'
export {
  WhatsAppCloudAdapter,
  XApiAdapter,
  SmsTwilioAdapter,
  QqOneBotAdapter,
  MacOsIMessageCompanionAdapter,
  GenericWebhookAdapter,
  WeChatVisualAdapter,
  createDefaultChannelBus,
} from './business-adapters.ts'
import type {
  ChannelSendInput,
  ChannelSendResult,
  ChannelStatusItem,
  InboundInboxRecord,
  InboundUrgency,
  OutboundChannelKind,
} from './types.ts'

export type * from './types.ts'
export {
  parseAllowlist,
  type BlockedSender,
  type ChannelAccessStatus,
  type InboundChatChannel,
} from './access.ts'
export { DiscordGatewayBridge, type DiscordInboundMessage } from './discord-gateway.ts'
export {
  FeishuWsBridge,
  computeFeishuSignature,
  handleFeishuWebhookPayload,
  sendFeishu,
  type FeishuInboundMessage,
  type FeishuWebhookOutcome,
} from './feishu.ts'
export { computeWebhookSignature, sendDiscord, sendEmail, sendSlack, verifyInboundAuth } from './senders.ts'
export {
  parseSlackInboundEvent,
  postSlackThreadReply,
  verifySlackSignature,
  type SlackInboundEvent,
} from './slack-events.ts'
export {
  TelegramBotBridge,
  parseTelegramAllowlist,
  type TelegramBridgeHooks,
  type TelegramBridgeOptions,
  type TelegramMediaItem,
  type TelegramUpdate,
} from './telegram.ts'
export { TelegramPairing, TelegramProblem, looksLikeTelegramToken, type TelegramOwner } from './telegram-pairing.ts'
export {
  extractWhatsAppMessages,
  parseWhatsAppAllowlist,
  sendWhatsAppText,
  verifyWhatsAppSignature,
  type WhatsAppInboundMessage,
} from './whatsapp.ts'

export type WhatsAppMessageHook = (msg: WhatsAppInboundMessage) => Promise<string>
export type SlackMessageHook = (ev: SlackInboundEvent) => Promise<string>
export type FeishuMessageHook = (msg: FeishuInboundMessage) => Promise<string>
export type DiscordMessageHook = (msg: DiscordInboundMessage) => Promise<string>
export type ReactiveEventHook = (ev: {
  readonly source: string
  readonly title: string
  readonly body: string
  readonly urgency: InboundUrgency
}) => Promise<void> | void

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

/** How the owner connects each app. Without it she makes up a way that doesn't exist. */
const HOW_TO_CONNECT: Readonly<Record<OutboundChannelKind, string>> = {
  telegram: 'Telegram isn\'t connected. The owner connects it in the app under Connections, Chat apps.',
  discord: 'Discord isn\'t connected. The owner connects it in the app under Connections, Chat apps.',
  slack: 'Slack isn\'t connected. The owner sets it up on the server, as the guide says under Chat apps.',
  whatsapp: 'WhatsApp isn\'t connected. The owner sets it up on the server, as the guide says under Chat apps.',
  feishu: 'Feishu isn\'t connected. The owner sets it up on the server, as the guide says under Chat apps.',
  email: 'No service that sends mail is set up on the server. For the mailboxes under Connections there is mail_draft.',
}
const NO_CHAT_APP = 'No chat app is connected. The owner connects Telegram or Discord in the app under Connections, Chat apps. Slack, WhatsApp and Feishu they set up on the server, as the guide says. What you answer here reaches the owner anyway.'
const NO_INBOX = 'No inbox service is set up on the server for this. For the mailboxes that the owner connects in the app under Connections there is mail_search.'
const APPS: Readonly<Record<OutboundChannelKind, string>> = { telegram: 'Telegram', discord: 'Discord', slack: 'Slack', whatsapp: 'WhatsApp', feishu: 'Feishu', email: 'a service that sends mail' }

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
  readonly discordAllowedUsersRef?: string
  readonly slackWebhookRef?: string
  readonly slackBotTokenRef?: string
  readonly slackDefaultChannel?: string
  readonly slackAllowedUsersRef?: string
  readonly feishuWebhookRef?: string
  readonly feishuWebhookSecretRef?: string
  readonly feishuAppIdRef?: string
  readonly feishuAppSecretRef?: string
  readonly feishuVerifyTokenRef?: string
  readonly feishuDefaultChatId?: string
  readonly feishuAllowedUsersRef?: string
  readonly emailApiUrlRef?: string
  readonly emailApiKeyRef?: string
  readonly emailFromAddress?: string
  readonly emailDefaultTo?: string
  readonly maxBodyBytes?: number
  readonly timeoutMs?: number
  readonly registerTools?: boolean
  readonly enableTelegramPolling?: boolean
  readonly enableDiscordGateway?: boolean
  readonly enableFeishuWs?: boolean
  readonly fetchFn?: typeof fetch
}

export class NyxChannelsService extends BaseNyxService {
  private readonly opts: NyxChannelsOptions
  private readonly disposers: Disposer[] = []
  private readonly blocked = new BlockedSenderLog()
  private readonly inFlight = new Set<Promise<void>>()
  private dbInstance: DatabaseSync | undefined
  private telegramBridge: TelegramBotBridge | undefined
  private discordGateway: DiscordGatewayBridge | undefined
  private feishuWs: FeishuWsBridge | undefined
  private telegramHooks: TelegramBridgeHooks = {}
  private whatsappHook: WhatsAppMessageHook | undefined
  private slackHook: SlackMessageHook | undefined
  private feishuHook: FeishuMessageHook | undefined
  private discordHook: DiscordMessageHook | undefined
  private reactiveEventHook: ReactiveEventHook | undefined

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

  setWhatsAppHook(fn: WhatsAppMessageHook | undefined): void {
    this.whatsappHook = fn
  }

  setSlackHook(fn: SlackMessageHook | undefined): void {
    this.slackHook = fn
  }

  setFeishuHook(fn: FeishuMessageHook | undefined): void {
    this.feishuHook = fn
  }

  setDiscordHook(fn: DiscordMessageHook | undefined): void {
    this.discordHook = fn
  }

  setReactiveEventHook(fn: ReactiveEventHook | undefined): void {
    this.reactiveEventHook = fn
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
    this.disposers.push(offerAbility(kernel, {
      id: 'messages', order: 50, name: 'Messages and alerts', about: 'Writes to you, and to others through your chat apps. Keeps drafts until you say yes.', tools: /^(?:channel_|pulse_notify$|draft_)/, isFixed: true, words: /\b(?:telegram|discord|slack|whatsapp|feishu|messages?|drafts?|notify|alerts?|(?:tell|write|text|send|let) (?!me\b|you\b)\w+)\b|消息|草稿|通知|告诉|发给|微信|飞书/,
      keys: [
        { name: 'TELEGRAM_BOT_TOKEN', label: 'Telegram: token of her bot' },
        { name: 'TELEGRAM_ALLOWED_USER_IDS', label: 'Telegram: accounts that she answers' },
        { name: 'DISCORD_BOT_TOKEN', label: 'Discord: token of her bot' },
        { name: 'DISCORD_ALLOWED_USER_IDS', label: 'Discord: accounts that she answers' },
        { name: 'DISCORD_WEBHOOK_URL', label: 'Discord: address for messages' },
        { name: 'SLACK_BOT_TOKEN', label: 'Slack: token of her bot' },
        { name: 'SLACK_SIGNING_SECRET', label: 'Slack: signing secret' },
        { name: 'WHATSAPP_ACCESS_TOKEN', label: 'WhatsApp: access token' },
        { name: 'WHATSAPP_VERIFY_TOKEN', label: 'WhatsApp: verify token' },
        { name: 'GITHUB_WEBHOOK_SECRET', label: 'GitHub: secret for its calls' },
      ],
    }))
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
      CREATE TABLE IF NOT EXISTS inbound_seen (
        source TEXT NOT NULL,
        message_key TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (source, message_key)
      ) WITHOUT ROWID;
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
      this.disposers.push(
        http.register({
          kind: 'exact',
          method: 'POST',
          path: '/webhooks/github',
          auth: 'anonymous',
          handler: async (req, res) => {
            await this.handleGitHubWebhook(req, res)
          },
        }),
        http.register({
          kind: 'exact',
          method: 'GET',
          path: '/webhooks/whatsapp',
          auth: 'anonymous',
          handler: (_req, res, url) => {
            const mode = url.searchParams.get('hub.mode')
            const token = url.searchParams.get('hub.verify_token')
            const challenge = url.searchParams.get('hub.challenge') ?? ''
            const expected = this.resolveSecret('WHATSAPP_VERIFY_TOKEN')
            if (mode === 'subscribe' && expected && token === expected) {
              res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
              res.end(challenge)
              return
            }
            writeJson(res, 403, { ok: false, error: 'invalid_verify_token' })
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: '/webhooks/whatsapp',
          auth: 'anonymous',
          handler: async (req, res) => {
            await this.handleWhatsAppWebhook(req, res)
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: '/webhooks/slack',
          auth: 'anonymous',
          handler: async (req, res) => {
            await this.handleSlackWebhook(req, res)
          },
        }),
        http.register({
          kind: 'exact',
          method: 'POST',
          path: '/webhooks/feishu',
          auth: 'anonymous',
          handler: async (req, res) => {
            await this.handleFeishuWebhook(req, res)
          },
        }),
      )
    }

    const pulse = kernel.get<NyxPulseService>('pulse')
    if (pulse !== undefined) {
      this.disposers.push(pulse.registerPushHook(async (msg) => {
        const formatted = `[${msg.urgency.toUpperCase()}] ${msg.title}\n${msg.body}`
        if (this.telegramBridge !== undefined) {
          await this.telegramBridge.broadcast(formatted)
          return
        }
        if (msg.urgency === 'high' || msg.urgency === 'critical' || msg.source === 'pulse-digest') {
          const discordWebhook = this.resolveSecret(this.opts.discordWebhookRef ?? 'DISCORD_WEBHOOK_URL')
          if (discordWebhook !== undefined && discordWebhook.trim().length > 0) {
            try {
              await sendDiscord({
                webhookUrl: discordWebhook,
                text: formatted,
                timeoutMs: this.opts.timeoutMs ?? 10_000,
              })
              return
            } catch {
              // Fall through to Slack/Feishu backups.
            }
          }
          const slackWebhook = this.resolveSecret(this.opts.slackWebhookRef ?? 'SLACK_WEBHOOK_URL')
          if (slackWebhook !== undefined && slackWebhook.trim().length > 0) {
            try {
              await sendSlack({
                webhookUrl: slackWebhook,
                text: formatted,
                timeoutMs: this.opts.timeoutMs ?? 10_000,
              })
              return
            } catch {
              // Fall through to Feishu backup.
            }
          }
          const feishuWebhook = this.resolveSecret(this.opts.feishuWebhookRef ?? 'FEISHU_WEBHOOK_URL')
          if (feishuWebhook !== undefined && feishuWebhook.trim().length > 0) {
            try {
              await sendFeishu({
                webhookUrl: feishuWebhook,
                ...(this.resolveSecret(this.opts.feishuWebhookSecretRef ?? 'FEISHU_WEBHOOK_SECRET')
                  ? { webhookSecret: this.resolveSecret(this.opts.feishuWebhookSecretRef ?? 'FEISHU_WEBHOOK_SECRET')! }
                  : {}),
                text: formatted,
                timeoutMs: this.opts.timeoutMs ?? 10_000,
                fetchFn: this.opts.fetchFn ?? fetch,
              })
            } catch {
              // Soft-isolate webhook fallback failures so Pulse never throws.
            }
          }
        }
      }))
    }

    this.startTelegram()
    this.startDiscord()

    const feishuAppId = this.resolveSecret(this.opts.feishuAppIdRef ?? 'FEISHU_APP_ID')
    const feishuAppSecret = this.resolveSecret(this.opts.feishuAppSecretRef ?? 'FEISHU_APP_SECRET')
    if (feishuAppId && feishuAppSecret && this.opts.enableFeishuWs !== false) {
      this.feishuWs = new FeishuWsBridge({
        appId: feishuAppId,
        appSecret: feishuAppSecret,
        onMessage: async (msg) => {
          if (!this.admitFeishu(msg) || !this.claimMessage('feishu', msg.messageId)) return ''
          this.recordInbox('feishu', `Feishu message from ${msg.senderId}`, msg.text, 'normal', Buffer.from(JSON.stringify(msg)))
          if (this.feishuHook === undefined) return ''
          return this.feishuHook(msg)
        },
      })
      void this.feishuWs.start(this.opts.fetchFn ?? fetch)
    }

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'channel_send',
            description: 'Send a message through a connected chat app. Without `to` or `targetId` it goes to the owner. Whether one to somebody else waits for the owner\'s yes is their choice. A mail is written with mail_draft, and an alert on the owner\'s devices comes from pulse_notify.',
            missing: args => this.connectedApps().length === 0 ? NO_CHAT_APP : args?.channel === undefined ? undefined : this.whyNot(args as unknown as ChannelSendInput),
            worksWith: () => this.connectedApps().map(app => APPS[app]).join(', '),
            parameters: {
              channel: { type: 'string', required: true, enum: ['discord', 'slack', 'feishu', 'email', 'telegram', 'whatsapp'] },
              text: { type: 'string', required: true },
              subject: { type: 'string', description: 'For email.' },
              to: { type: 'string', description: 'For whatsapp a phone number with its country code, for email an address.' },
              targetId: { type: 'string', description: 'For telegram, discord, slack and feishu: the id of the chat or channel.' },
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
            description: 'See which chat apps are connected, and in which way.',
            parameters: {},
            execute: async () => ({ channels: await this.listChannels() }),
          })),
          tools.register(defineTool({
            name: 'channel_inbox',
            description: 'List what came in last from outside, newest first: messages in chat apps, and events that other services sent, such as GitHub. Mail is in mail_search.',
            parameters: { limit: { type: 'integer', description: '20 without it, 100 at most.' } },
            execute: args => ({ items: this.listInbox(typeof args.limit === 'number' ? args.limit : 20) }),
          })),
          tools.register(defineTool({
            name: 'email_inbox_triage',
            description: 'Read unread mail from an inbox service or a Google token that stands in the settings of the server. For the mailboxes that the owner connected in the app, take mail_search.',
            missing: () => this.hasInbox() ? undefined : NO_INBOX,
            parameters: {
              limit: { type: 'integer', description: '10 without it, 20 at most.' },
              query: { type: 'string', description: 'In the words of a Gmail search. Default: is:unread.' },
            },
            execute: async args => this.triageEmailInbox({
              limit: typeof args.limit === 'number' ? args.limit : 10,
              query: typeof args.query === 'string' ? args.query : 'is:unread',
            }),
          })),
        )
      }
    }
  }

  /** Telegram's own server, unless the owner runs one. */
  private telegramWay(): { apiBaseUrl?: string, fetchFn?: typeof fetch } {
    const apiBaseUrl = this.resolveSecret('TELEGRAM_API_URL')
    return { ...(apiBaseUrl === undefined ? {} : { apiBaseUrl }), ...(this.opts.fetchFn === undefined ? {} : { fetchFn: this.opts.fetchFn }) }
  }

  /** Connect a bot, or one more account of the owner with the bot that is saved. */
  async pairTelegram(token: string): Promise<TelegramPairing> {
    const pairing = await TelegramPairing.start({ token, ...this.telegramWay() })
    if (this.telegramBridge?.isRunning() === true && token === this.resolveSecret(this.opts.telegramTokenRef ?? 'TELEGRAM_BOT_TOKEN')) {
      pairing.isHeardElsewhere = true
      this.telegramBridge.listenFor(pairing)
    }
    return pairing
  }

  private startTelegram(): void {
    const tgToken = this.resolveSecret(this.opts.telegramTokenRef ?? 'TELEGRAM_BOT_TOKEN')
    const tgUsers = parseTelegramAllowlist(
      this.resolveSecret(this.opts.telegramAllowedUsersRef ?? 'TELEGRAM_ALLOWED_USER_IDS'),
    )
    if (tgToken && tgUsers.length > 0) {
      this.telegramBridge = new TelegramBotBridge({
        token: tgToken,
        allowedUserIds: tgUsers,
        hooks: this.telegramHooks,
        ...this.telegramWay(),
      })
      if (this.opts.enableTelegramPolling !== false) {
        this.telegramBridge.start()
      }
    }
  }

  private startDiscord(): void {
    const discordBotToken = this.resolveSecret(this.opts.discordBotTokenRef ?? 'DISCORD_BOT_TOKEN')
    if (discordBotToken && this.opts.enableDiscordGateway !== false) {
      this.discordGateway = new DiscordGatewayBridge({
        botToken: discordBotToken,
        allowedUserIds: [...this.allowedAccounts('discord')],
        onBlocked: (userId, userName) => { this.blocked.note('discord', userId, userName) },
        onMessage: async (msg) => {
          if (!this.claimMessage('discord', msg.id)) return ''
          this.recordInbox('discord', `Discord ${msg.isDm ? 'DM' : 'mention'} from ${msg.authorName}`, msg.content, 'normal', Buffer.from(JSON.stringify(msg)))
          if (this.discordHook === undefined) return ''
          return this.discordHook(msg)
        },
        fetchFn: this.opts.fetchFn ?? fetch,
      })
      this.discordGateway.start()
    }
  }

  /** Begin again with the token and the accounts that are stored now. Without a token the app stays disconnected. */
  async reconnect(channel: 'telegram' | 'discord'): Promise<void> {
    if (channel === 'telegram') {
      await this.telegramBridge?.stop()
      this.telegramBridge = undefined
      this.startTelegram()
    } else {
      this.discordGateway?.stop()
      this.discordGateway = undefined
      this.startDiscord()
    }
  }

  override async stop(): Promise<void> {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    if (this.telegramBridge !== undefined) {
      await this.telegramBridge.stop()
      this.telegramBridge = undefined
    }
    if (this.discordGateway !== undefined) {
      this.discordGateway.stop()
      this.discordGateway = undefined
    }
    if (this.feishuWs !== undefined) {
      this.feishuWs.stop()
      this.feishuWs = undefined
    }
    this.dbInstance?.close()
    this.dbInstance = undefined
    await super.stop()
  }

  private accessSetting(channel: InboundChatChannel): string {
    switch (channel) {
      case 'telegram': return this.opts.telegramAllowedUsersRef ?? 'TELEGRAM_ALLOWED_USER_IDS'
      case 'discord': return this.opts.discordAllowedUsersRef ?? 'DISCORD_ALLOWED_USER_IDS'
      case 'slack': return this.opts.slackAllowedUsersRef ?? 'SLACK_ALLOWED_USER_IDS'
      case 'feishu': return this.opts.feishuAllowedUsersRef ?? 'FEISHU_ALLOWED_USER_IDS'
      case 'whatsapp': return 'WHATSAPP_ALLOWED_PHONES'
    }
  }

  private allowedAccounts(channel: InboundChatChannel): Set<string> {
    const raw = this.resolveSecret(this.accessSetting(channel))
    return channel === 'whatsapp' ? parseWhatsAppAllowlist(raw) : parseAllowlist(raw)
  }

  /** Let an account in only when it is on the owner's list. An empty list lets nobody in. */
  private admit(channel: InboundChatChannel, accountIds: readonly string[], name?: string): boolean {
    const allowed = this.allowedAccounts(channel)
    if (accountIds.some(id => allowed.has(id))) return true
    this.blocked.note(channel, accountIds[0] ?? 'unknown', name)
    return false
  }

  private admitFeishu(msg: FeishuInboundMessage): boolean {
    return this.admit('feishu', msg.senderIds)
  }

  /** Whether each chat app is connected and whose accounts it listens to. */
  listAccess(): ChannelAccessStatus[] {
    const has = (...names: string[]): boolean => names.every(name => Boolean(this.resolveSecret(name)?.trim()))
    const connected: Record<InboundChatChannel, boolean> = {
      telegram: has(this.opts.telegramTokenRef ?? 'TELEGRAM_BOT_TOKEN'),
      discord: has(this.opts.discordBotTokenRef ?? 'DISCORD_BOT_TOKEN'),
      slack: has('SLACK_SIGNING_SECRET'),
      whatsapp: has('WHATSAPP_APP_SECRET'),
      feishu: has(this.opts.feishuAppIdRef ?? 'FEISHU_APP_ID', this.opts.feishuAppSecretRef ?? 'FEISHU_APP_SECRET')
        || has(this.opts.feishuVerifyTokenRef ?? 'FEISHU_VERIFICATION_TOKEN'),
    }
    return (Object.keys(connected) as InboundChatChannel[]).map(channel => ({
      channel,
      connected: connected[channel],
      allowedCount: this.allowedAccounts(channel).size,
      setting: this.accessSetting(channel),
    }))
  }

  /** Accounts that wrote recently and got no answer. */
  listBlockedSenders(): BlockedSender[] {
    return this.blocked.list()
  }

  /** Return true the first time a message is seen, and false for every repeated delivery of it. */
  private claimMessage(source: string, messageKey: string, now: number = Date.now()): boolean {
    if (messageKey.length === 0) return true
    this.db.prepare('DELETE FROM inbound_seen WHERE seen_at < ?').run(now - 7 * 86_400_000)
    const info = this.db.prepare('INSERT OR IGNORE INTO inbound_seen (source, message_key, seen_at) VALUES (?, ?, ?)')
      .run(source, messageKey, now)
    return Number(info.changes) > 0
  }

  /** Work on a message after the sender's server has its reply, so that it doesn't deliver the message again. */
  private runAfterReply(work: () => Promise<void>): void {
    const task = work().catch(() => undefined).finally(() => { this.inFlight.delete(task) })
    this.inFlight.add(task)
  }

  /** Wait until every accepted message has been answered. */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all(this.inFlight)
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

    if (parsed.triggerAgent === true && this.reactiveEventHook !== undefined) {
      void Promise.resolve(this.reactiveEventHook({ source, title, body, urgency })).catch(() => {})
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
    const bodyText = JSON.stringify(payload).slice(0, 4000)
    const id = this.recordInbox('github', title, bodyText, urgency, rawBody)
    if (urgency === 'high') {
      const pulse = this.kernelRef?.get<NyxPulseService>('pulse')
      if (pulse !== undefined) {
        await pulse.notify({ title, body: `Received ${event} webhook from ${repo}`, urgency, source: 'github' })
      }
    }
    const wfRun = typeof payload.workflow_run === 'object' && payload.workflow_run !== null
      ? payload.workflow_run as { conclusion?: string }
      : undefined
    const shouldWake = (event === 'workflow_run' && wfRun?.conclusion === 'failure')
      || /@nyx\b/i.test(bodyText)
    if (shouldWake && this.reactiveEventHook !== undefined) {
      void Promise.resolve(this.reactiveEventHook({ source: 'github', title, body: bodyText, urgency })).catch(() => {})
    }
    writeJson(res, 200, { ok: true, id, event, repo })
  }

  private async handleWhatsAppWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawBody = await readBoundedBody(req, this.opts.maxBodyBytes ?? 131_072)
    if (rawBody === undefined) {
      writeJson(res, 413, { ok: false, error: 'payload_too_large' })
      return
    }
    const appSecret = this.resolveSecret('WHATSAPP_APP_SECRET')
    const sig = firstHeader(req.headers['x-hub-signature-256'])
    if (!verifyWhatsAppSignature(appSecret, rawBody, sig)) {
      writeJson(res, 401, { ok: false, error: 'invalid_whatsapp_signature' })
      return
    }
    let payload: unknown
    try {
      payload = JSON.parse(rawBody.toString('utf8'))
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid_json' })
      return
    }
    // One delivery can hold messages from several people, so only the accepted ones are kept.
    const accepted = extractWhatsAppMessages(payload)
      .filter(msg => this.admit('whatsapp', [msg.from]) && this.claimMessage('whatsapp', msg.messageId))
    for (const msg of accepted) {
      this.recordInbox('whatsapp', `WhatsApp from ${msg.from}`, msg.text, 'normal', Buffer.from(JSON.stringify(msg)))
    }
    writeJson(res, 200, { ok: true, handled: accepted.length })
    this.runAfterReply(async () => {
      for (const msg of accepted) {
        if (this.whatsappHook === undefined) return
        const reply = await this.whatsappHook(msg).catch(() => 'Sorry, I could not finish that. Please try again.')
        if (reply.trim().length > 0) {
          await sendWhatsAppText({
            phoneNumberId: this.resolveSecret('WHATSAPP_PHONE_NUMBER_ID'),
            accessToken: this.resolveSecret('WHATSAPP_ACCESS_TOKEN'),
            to: msg.from,
            text: reply,
            fetchFn: this.opts.fetchFn ?? fetch,
          }).catch(() => {})
        }
      }
    })
  }

  private async handleSlackWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawBody = await readBoundedBody(req, this.opts.maxBodyBytes ?? 131_072)
    if (rawBody === undefined) {
      writeJson(res, 413, { ok: false, error: 'payload_too_large' })
      return
    }
    const signingSecret = this.resolveSecret('SLACK_SIGNING_SECRET')
    const ts = firstHeader(req.headers['x-slack-request-timestamp'])
    const sig = firstHeader(req.headers['x-slack-signature'])
    if (!verifySlackSignature(signingSecret, ts, rawBody, sig)) {
      writeJson(res, 401, { ok: false, error: 'invalid_slack_signature' })
      return
    }
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid_json' })
      return
    }
    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      writeJson(res, 200, { challenge: payload.challenge })
      return
    }
    const ev = parseSlackInboundEvent(payload)
    const handled = ev !== undefined && this.admit('slack', [ev.user]) && this.claimMessage('slack', ev.messageKey)
    // Slack delivers an event again when it has no answer within three seconds.
    writeJson(res, 200, { ok: true, handled })
    if (ev === undefined || !handled) return
    this.recordInbox('slack', `Slack ${ev.type} in ${ev.channel}`, ev.text, 'normal', rawBody)
    this.runAfterReply(async () => {
      if (this.slackHook === undefined) return
      const reply = await this.slackHook(ev).catch(() => 'Sorry, I could not finish that. Please try again.')
      if (reply.trim().length === 0) return
      await postSlackThreadReply({
        botToken: this.resolveSecret(this.opts.slackBotTokenRef ?? 'SLACK_BOT_TOKEN'),
        channel: ev.channel,
        // In a direct message, answer in the conversation itself unless the owner started a thread.
        threadTs: ev.isDm && !ev.inThread ? undefined : ev.threadTs,
        text: reply,
        fetchFn: this.opts.fetchFn ?? fetch,
      })
    })
  }

  private async handleFeishuWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawBody = await readBoundedBody(req, this.opts.maxBodyBytes ?? 131_072)
    if (rawBody === undefined) {
      writeJson(res, 413, { ok: false, error: 'payload_too_large' })
      return
    }
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid_json' })
      return
    }
    // Fail closed: this route is public, and its messages reach the agent as owner instructions.
    const verifyToken = this.resolveSecret(this.opts.feishuVerifyTokenRef ?? 'FEISHU_VERIFICATION_TOKEN')?.trim()
    if (!verifyToken) {
      writeJson(res, 401, { ok: false, error: 'invalid_feishu_token' })
      return
    }
    const out: FeishuWebhookOutcome = handleFeishuWebhookPayload(payload, verifyToken)
    if (out.kind === 'unauthorized') {
      writeJson(res, 401, { ok: false, error: 'invalid_feishu_token' })
      return
    }
    if (out.kind === 'challenge') {
      writeJson(res, 200, { challenge: out.challenge })
      return
    }
    const msg = out.message
    const handled = msg !== undefined && this.admitFeishu(msg) && this.claimMessage('feishu', msg.messageId)
    writeJson(res, 200, { ok: true, handled })
    if (msg === undefined || !handled) return
    this.recordInbox('feishu', `Feishu message from ${msg.senderId}`, msg.text, 'normal', rawBody)
    this.runAfterReply(async () => {
      if (this.feishuHook === undefined) return
      const reply = await this.feishuHook(msg).catch(() => 'Sorry, I could not finish that. Please try again.')
      if (reply.trim().length === 0 || !msg.chatId) return
      await sendFeishu({
        appId: this.resolveSecret(this.opts.feishuAppIdRef ?? 'FEISHU_APP_ID') ?? '',
        appSecret: this.resolveSecret(this.opts.feishuAppSecretRef ?? 'FEISHU_APP_SECRET') ?? '',
        receiveId: msg.chatId,
        receiveIdType: 'chat_id',
        text: reply,
        fetchFn: this.opts.fetchFn ?? fetch,
      })
    })
  }

  private hasInbox(): boolean { return ['EMAIL_INBOX_API_URL', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'GMAIL_ACCESS_TOKEN'].some(name => Boolean(this.resolveSecret(name))) }

  /** The apps through which something can go out. */
  private connectedApps(): OutboundChannelKind[] {
    const has = (...names: string[]): boolean => names.every(name => Boolean(this.resolveSecret(name)))
    const { opts } = this
    return (Object.keys(APPS) as OutboundChannelKind[]).filter((app) => {
      switch (app) {
        case 'telegram': return this.telegramBridge !== undefined
        case 'discord': return has(opts.discordWebhookRef ?? 'DISCORD_WEBHOOK_URL') || has(opts.discordBotTokenRef ?? 'DISCORD_BOT_TOKEN')
        case 'slack': return has(opts.slackWebhookRef ?? 'SLACK_WEBHOOK_URL') || has(opts.slackBotTokenRef ?? 'SLACK_BOT_TOKEN')
        case 'whatsapp': return has('WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN')
        case 'feishu': return has(opts.feishuWebhookRef ?? 'FEISHU_WEBHOOK_URL') || has(opts.feishuAppIdRef ?? 'FEISHU_APP_ID', opts.feishuAppSecretRef ?? 'FEISHU_APP_SECRET')
        case 'email': return has(opts.emailApiKeyRef ?? 'EMAIL_API_KEY') && Boolean(opts.emailFromAddress ?? process.env.EMAIL_FROM_ADDRESS)
      }
    })
  }

  /** Why this message can't go out, before anything is tried. */
  private whyNot({ channel, to, targetId }: ChannelSendInput): string | undefined {
    if (!this.connectedApps().includes(channel)) return HOW_TO_CONNECT[channel]
    const { opts } = this
    const known = {
      telegram: 'the owner',
      discord: targetId ?? opts.discordDefaultChannelId ?? this.resolveSecret(opts.discordWebhookRef ?? 'DISCORD_WEBHOOK_URL'),
      slack: targetId ?? opts.slackDefaultChannel ?? this.resolveSecret(opts.slackWebhookRef ?? 'SLACK_WEBHOOK_URL'),
      feishu: targetId ?? opts.feishuDefaultChatId ?? this.resolveSecret('FEISHU_DEFAULT_CHAT_ID') ?? this.resolveSecret(opts.feishuWebhookRef ?? 'FEISHU_WEBHOOK_URL'),
      whatsapp: to ?? targetId ?? this.resolveSecret('WHATSAPP_DEFAULT_TO'),
      email: to ?? opts.emailDefaultTo ?? process.env.EMAIL_DEFAULT_TO,
    }[channel]
    return known ? undefined : `${APPS[channel]} is connected, but no place is set where messages to the owner go. Say where in \`${channel === 'whatsapp' || channel === 'email' ? 'to' : 'targetId'}\`.`
  }

  async triageEmailInbox(input: { readonly limit?: number; readonly query?: string } = {}): Promise<{
    source: string
    emails: { id: string; from: string; subject: string; spotlightedBody: string }[]
  }> {
    const limit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 10)))
    const fetchFn = this.opts.fetchFn ?? fetch
    const customUrl = this.resolveSecret('EMAIL_INBOX_API_URL')
    const gmailToken = this.resolveSecret('GOOGLE_OAUTH_ACCESS_TOKEN') ?? this.resolveSecret('GMAIL_ACCESS_TOKEN')
    if (customUrl) {
      const apiKey = this.resolveSecret(this.opts.emailApiKeyRef ?? 'EMAIL_API_KEY')
      const res = await fetchFn(customUrl, {
        headers: { ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), accept: 'application/json' },
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      })
      if (!res.ok) throw new Error(`Inbox API HTTP ${res.status}`)
      const data = await res.json() as { messages?: { id?: string; from?: string; subject?: string; body?: string }[] }
      const emails = (data.messages ?? []).slice(0, limit).map((m, idx) => ({
        id: m.id ?? `mail_${idx}`,
        from: m.from ?? 'unknown',
        subject: m.subject ?? '(no subject)',
        spotlightedBody: `<<<UNTRUSTED_EMAIL_DATA>>>\n${(m.body ?? '').slice(0, 1500)}\n<<<END_UNTRUSTED_EMAIL_DATA>>>`,
      }))
      return { source: 'custom-inbox-api', emails }
    }
    if (gmailToken) {
      const q = encodeURIComponent(input.query ?? 'is:unread')
      const listRes = await fetchFn(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${q}&maxResults=${limit}`,
        { headers: { authorization: `Bearer ${gmailToken}` }, signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000) },
      )
      if (!listRes.ok) throw new Error(`Gmail HTTP ${listRes.status}`)
      const listData = await listRes.json() as { messages?: { id: string }[] }
      const emails: { id: string; from: string; subject: string; spotlightedBody: string }[] = []
      for (const ref of (listData.messages ?? []).slice(0, limit)) {
        const msgRes = await fetchFn(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}?format=metadata`,
          { headers: { authorization: `Bearer ${gmailToken}` }, signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000) },
        )
        if (!msgRes.ok) continue
        const msgData = await msgRes.json() as { snippet?: string; payload?: { headers?: { name: string; value: string }[] } }
        const headers = msgData.payload?.headers ?? []
        const from = headers.find(h => h.name.toLowerCase() === 'from')?.value ?? 'unknown'
        const subject = headers.find(h => h.name.toLowerCase() === 'subject')?.value ?? '(no subject)'
        emails.push({
          id: ref.id,
          from,
          subject,
          spotlightedBody: `<<<UNTRUSTED_EMAIL_DATA>>>\n${(msgData.snippet ?? '').slice(0, 1500)}\n<<<END_UNTRUSTED_EMAIL_DATA>>>`,
        })
      }
      return { source: 'gmail', emails }
    }
    return { source: 'unconfigured', emails: [] }
  }

  async send(input: ChannelSendInput, signal?: AbortSignal): Promise<ChannelSendResult> {
    const timeoutMs = this.opts.timeoutMs ?? 15_000
    const problem = this.whyNot(input)
    if (problem !== undefined) return { channel: input.channel, ok: false, status: 0, error: problem }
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
    if (input.channel === 'feishu') {
      const webhookUrl = this.resolveSecret(this.opts.feishuWebhookRef ?? 'FEISHU_WEBHOOK_URL')
      const webhookSecret = this.resolveSecret(this.opts.feishuWebhookSecretRef ?? 'FEISHU_WEBHOOK_SECRET')
      const appId = this.resolveSecret(this.opts.feishuAppIdRef ?? 'FEISHU_APP_ID')
      const appSecret = this.resolveSecret(this.opts.feishuAppSecretRef ?? 'FEISHU_APP_SECRET')
      const receiveId = input.targetId ?? this.opts.feishuDefaultChatId ?? this.resolveSecret('FEISHU_DEFAULT_CHAT_ID')
      const out = await sendFeishu({
        text: input.text,
        ...(webhookUrl ? { webhookUrl } : {}),
        ...(webhookSecret ? { webhookSecret } : {}),
        ...(appId ? { appId } : {}),
        ...(appSecret ? { appSecret } : {}),
        ...(receiveId ? { receiveId } : {}),
        timeoutMs,
        fetchFn: this.opts.fetchFn ?? fetch,
      })
      return { channel: 'feishu', ok: out.ok, status: out.status, ...(out.error ? { error: out.error } : {}) }
    }
    if (input.channel === 'telegram') {
      const ok = input.targetId !== undefined
        ? await this.telegramBridge?.sendMessage(input.targetId, input.text) === true
        : (await this.telegramBridge?.broadcast(input.text) ?? 0) > 0
      return { channel: 'telegram', ok, status: ok ? 200 : 502 }
    }
    if (input.channel === 'whatsapp') {
      const wa = await sendWhatsAppText({
        phoneNumberId: this.resolveSecret('WHATSAPP_PHONE_NUMBER_ID'),
        accessToken: this.resolveSecret('WHATSAPP_ACCESS_TOKEN'),
        to: input.to ?? input.targetId ?? this.resolveSecret('WHATSAPP_DEFAULT_TO'),
        text: input.text,
        fetchFn: this.opts.fetchFn ?? fetch,
        timeoutMs,
      })
      return { channel: 'whatsapp', ok: wa.ok, status: wa.status, ...(wa.ok ? {} : { error: wa.message }) }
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
    return this.channelStates()
  }

  private channelStates(): ChannelStatusItem[] {
    const discordHook = this.resolveSecret(this.opts.discordWebhookRef ?? 'DISCORD_WEBHOOK_URL')
    const discordToken = this.resolveSecret(this.opts.discordBotTokenRef ?? 'DISCORD_BOT_TOKEN')
    const slackHook = this.resolveSecret(this.opts.slackWebhookRef ?? 'SLACK_WEBHOOK_URL')
    const slackToken = this.resolveSecret(this.opts.slackBotTokenRef ?? 'SLACK_BOT_TOKEN')
    const feishuHook = this.resolveSecret(this.opts.feishuWebhookRef ?? 'FEISHU_WEBHOOK_URL')
    const feishuAppId = this.resolveSecret(this.opts.feishuAppIdRef ?? 'FEISHU_APP_ID')
    const feishuAppSecret = this.resolveSecret(this.opts.feishuAppSecretRef ?? 'FEISHU_APP_SECRET')
    const emailKey = this.resolveSecret(this.opts.emailApiKeyRef ?? 'EMAIL_API_KEY')
    const emailFrom = this.opts.emailFromAddress ?? process.env.EMAIL_FROM_ADDRESS
    const tgToken = this.resolveSecret(this.opts.telegramTokenRef ?? 'TELEGRAM_BOT_TOKEN')
    const waToken = this.resolveSecret('WHATSAPP_ACCESS_TOKEN')
    const waPhoneId = this.resolveSecret('WHATSAPP_PHONE_NUMBER_ID')
    return [
      {
        channel: 'discord',
        configured: Boolean(discordHook || discordToken),
        mode: discordToken ? 'gateway-ws' : (discordHook ? 'webhook' : 'unconfigured'),
      },
      {
        channel: 'slack',
        configured: Boolean(slackHook || (slackToken && this.opts.slackDefaultChannel)),
        mode: slackHook ? 'webhook' : (slackToken ? 'bot-api' : 'unconfigured'),
      },
      {
        channel: 'feishu',
        configured: Boolean(feishuHook || (feishuAppId && feishuAppSecret)),
        mode: feishuAppId && feishuAppSecret ? 'ws-openapi' : (feishuHook ? 'webhook' : 'unconfigured'),
      },
      {
        channel: 'email',
        configured: Boolean(emailKey && emailFrom),
        mode: emailKey ? 'resend-api' : 'unconfigured',
      },
      {
        channel: 'telegram',
        configured: Boolean(tgToken),
        mode: tgToken ? 'long-polling-bot' : 'unconfigured',
      },
      {
        channel: 'whatsapp',
        configured: Boolean(waToken && waPhoneId),
        mode: waToken && waPhoneId ? 'cloud-webhook' : 'unconfigured',
      },
    ]
  }

  listInbox(limit: number = 20): InboundInboxRecord[] {
    const clamped = Math.max(1, Math.min(100, Math.floor(limit)))
    const rows = this.db.prepare('SELECT * FROM inbound_inbox ORDER BY id DESC LIMIT ?').all(clamped)
    return rows.map(readInboxRow)
  }
}

export {
  PluggableChannelBus,
  type ChannelBusAdapter,
  type ChannelInboundMessage,
  type ChannelLayer,
  type ChannelOutboundRequest,
  type ChannelPlatform,
  type ChannelSendResult,
} from './channel-bus.ts'
