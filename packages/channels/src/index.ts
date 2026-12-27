/**
 * @nyx-os/channels — The chat apps through which the owner writes to her: Telegram, Discord, Slack, WhatsApp, Feishu, QQ
 * and SMS. Also mail through a service, signed webhooks (`/nyx/webhooks/inbound`, `/webhooks/github`), and her inbox.
 * @module @nyx-os/channels
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  BaseNyxService,
  offerAbility,
  defineTool,
  publicAddress,
  readBoundedBody,
  safeEqualString,
  verifyHmacOrBearer,
  writeJson,
  writeText,
  type CredentialsVault,
  type Disposer,
  type NyxHttpServer,
  type NyxKernel,
  type SettingsStore,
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
import { CHAT_APPS, readAccounts } from './chat-apps.ts'
import { CANT_READ, ChatProblem, FAILED, asPassedOn, isShuttingDown, needsNoWord, placeOf, sourcesBelow, type ChatMedia, type ChatMessage, type ChatPlace, type HeardMessage } from './chat.ts'
import { DISCORD_API, DiscordGateway, whoOnDiscord } from './discord-gateway.ts'
import { FeishuConnection } from './feishu-connection.ts'
import { FEISHU_API, feishuToken, handleFeishuWebhookPayload, openFeishuEvent, sendFeishu, verifyFeishuCall, type FeishuWay } from './feishu.ts'
import { Incoming } from './incoming.ts'
import { OneBotConnection } from './onebot.ts'
import { sendDiscord, sendEmail, sendSlack } from './senders.ts'
import { parseSlackInboundEvent, verifySlackSignature, whoOnSlack } from './slack-events.ts'
import { TelegramBotBridge, parseTelegramAllowlist, type TelegramBridgeHooks, type TelegramUpdate } from './telegram.ts'
import { TelegramPairing, TelegramProblem } from './telegram-pairing.ts'
import { claimNumber, digitsOf, readTwilioMessage, sendSms, verifyTwilioSignature, type TwilioWay } from './twilio.ts'
import { extractWhatsAppMessages, sendWhatsAppText, verifyWhatsAppSignature, whoOnWhatsApp } from './whatsapp.ts'
import type {
  ChannelSendInput,
  ChannelSendResult,
  ChannelStatusItem,
  InboundInboxRecord,
  InboundUrgency,
  OutboundChannelKind,
} from './types.ts'

export type * from './types.ts'
export { parseAllowlist, type BlockedSender, type ChannelAccessStatus, type InboundChatChannel } from './access.ts'
export { ChatProblem, needsNoWord, sessionIn, wordsAsFile, type ChatMedia, type HeardMessage } from './chat.ts'
export { computeFeishuSignature } from './feishu.ts'
export {
  TelegramBotBridge,
  parseTelegramAllowlist,
  type TelegramBridgeHooks,
  type TelegramBridgeOptions,
  type TelegramMediaItem,
  type TelegramUpdate,
} from './telegram.ts'
export { TelegramPairing, TelegramProblem, looksLikeTelegramToken, type TelegramOwner } from './telegram-pairing.ts'

/** Somebody that the owner allows wrote to her. What it gives back is her answer. */
export type ChatHook = (msg: HeardMessage) => Promise<string>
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

const IN_THE_APP = 'The owner connects it in the app under Connections, Chat apps.'
const NO_CHAT_APP = `No chat app is connected. The owner connects one in the app under Connections, Chat apps: Telegram, Discord, Slack, WhatsApp, Feishu, QQ or SMS. What you answer here reaches the owner anyway.`
const APPS: Readonly<Record<OutboundChannelKind, string>> = { telegram: 'Telegram', discord: 'Discord', slack: 'Slack', whatsapp: 'WhatsApp', feishu: 'Feishu', qq: 'QQ', sms: 'SMS', email: 'a service that sends mail' }
/** How the owner connects each app. Without it she makes up a way that doesn't exist. */
const howToConnect = (app: OutboundChannelKind): string => app === 'email' ? 'No service that sends mail is set up on the server. For the mailboxes under Connections there is mail_draft.' : `${APPS[app]} isn't connected. ${IN_THE_APP}`
/** Where the settings of the chat apps stand that are no keys. */
const CHAT_SETTINGS = 'chatApps'
/** Whether the owner answers her questions and drafts in Telegram too. */
const TELEGRAM_DECIDES = 'telegramDecides'
/** Texts of strangers, such as codes. */
const FROM_STRANGERS = 'sms-other'
const WEEK_MS = 7 * 86_400_000
/** So many texts in an hour get an answer. Each one is paid for, and anybody can write under the owner's number. */
const MOST_TEXTS = 30
/** At the end, answers that stand already get this long to go out. */
const LAST_WORDS_MS = 3000

function firstHeader(value: string | readonly string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

export interface NyxChannelsOptions {
  readonly dbPath?: string
  readonly discordDefaultChannelId?: string
  readonly slackDefaultChannel?: string
  readonly emailFromAddress?: string
  readonly emailDefaultTo?: string
  readonly maxBodyBytes?: number
  readonly timeoutMs?: number
  readonly registerTools?: boolean
  readonly enableTelegramPolling?: boolean
  readonly enableDiscordGateway?: boolean
  readonly enableFeishuWs?: boolean
  readonly enableQq?: boolean
  /** Whoever puts her together calls `open()` once somebody is there who answers. Without it she listens at once. */
  readonly opensLater?: boolean
  readonly fetchFn?: typeof fetch
}

export class NyxChannelsService extends BaseNyxService {
  private readonly opts: NyxChannelsOptions
  private readonly disposers: Disposer[] = []
  private readonly blocked = new BlockedSenderLog()
  private readonly inFlight = new Set<Promise<void>>()
  /** When the last texts came in that she answered. */
  private textedAt: number[] = []
  /** The conversations in which she works on an answer right now, with how many. */
  private readonly busy = new Map<string, number>()
  /** For each conversation, until the files of its last message are there. What came first is read first. */
  private readonly fetching = new Map<string, Promise<unknown>>()
  private isOpen = false
  private incomingStore: Incoming | undefined
  private dbInstance: DatabaseSync | undefined
  private telegramBridge: TelegramBotBridge | undefined
  private discord: DiscordGateway | undefined
  private feishu: FeishuConnection | undefined
  private qq: OneBotConnection | undefined
  private telegramHooks: TelegramBridgeHooks = {}
  private chatHook: ChatHook | undefined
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

  /** Who answers in every chat app but Telegram, which can do more and has hooks of its own. */
  setChatHook(fn: ChatHook | undefined): void {
    this.chatHook = fn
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

  private get incoming(): Incoming {
    if (this.incomingStore === undefined) throw new Error('NyxChannelsService has not been started.')
    return this.incomingStore
  }

  private get fetchFn(): typeof fetch { return this.opts.fetchFn ?? fetch }
  private get settings(): SettingsStore | undefined { return this.kernelRef?.get<SettingsStore>('settings') }

  /** What the owner chose in the form, which are no keys: her number, or the accounts on a list. */
  private chosen(): Readonly<Record<string, unknown>> {
    const kept = this.settings?.get(CHAT_SETTINGS)
    return typeof kept === 'object' && kept !== null ? kept as Record<string, unknown> : {}
  }

  private resolveSecret(name: string): string | undefined {
    const chosen = this.chosen()[name]
    if (typeof chosen === 'string') return chosen
    const vault = this.kernelRef?.get<CredentialsVault>('vault')
    return vault !== undefined ? vault.resolve(name) : process.env[name]
  }

  private has(...names: string[]): boolean { return names.every(name => Boolean(this.resolveSecret(name)?.trim())) }

  /** Where the owner opens her from outside, if there is such a place. */
  private address(): string | undefined { return publicAddress(this.settings, this.resolveSecret('NYX_PUBLIC_URL')) }

  private get feishuWay(): FeishuWay {
    return { api: this.resolveSecret('FEISHU_API_URL')?.replace(/\/+$/, '') ?? FEISHU_API, appId: this.resolveSecret('FEISHU_APP_ID') ?? '', appSecret: this.resolveSecret('FEISHU_APP_SECRET') ?? '', fetchFn: this.fetchFn }
  }

  private get twilioWay(): TwilioWay {
    return { sid: this.resolveSecret('TWILIO_ACCOUNT_SID') ?? '', token: this.resolveSecret('TWILIO_AUTH_TOKEN') ?? '', number: this.resolveSecret('TWILIO_FROM_NUMBER') ?? '', fetchFn: this.fetchFn }
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.disposers.push(offerAbility(kernel, {
      id: 'messages', order: 50, name: 'Messages and alerts', about: 'Writes to you, and to others through your chat apps. Keeps drafts until you say yes.', tools: /^(?:channel_|pulse_notify$|draft_)/, isFixed: true, words: /\b(?:telegram|discord|slack|whatsapp|feishu|lark|qq|sms|(?:verification|one-time|sign-in) codes?|messages?|drafts?|notify|alerts?|(?:tell|write|text|send|let) (?!me\b|you\b)\w+)\b|消息|短信|验证码|草稿|通知|告诉|发给|微信|飞书/i,
      keys: [
        { name: 'TELEGRAM_BOT_TOKEN', label: 'Telegram: token of her bot' },
        { name: 'TELEGRAM_ALLOWED_USER_IDS', label: 'Telegram: accounts that she answers' },
        { name: 'DISCORD_BOT_TOKEN', label: 'Discord: token of her bot' },
        { name: 'DISCORD_ALLOWED_USER_IDS', label: 'Discord: accounts that she answers' },
        { name: 'DISCORD_WEBHOOK_URL', label: 'Discord: address for messages' },
        { name: 'SLACK_BOT_TOKEN', label: 'Slack: token of her bot' },
        { name: 'SLACK_SIGNING_SECRET', label: 'Slack: signing secret' },
        { name: 'WHATSAPP_ACCESS_TOKEN', label: 'WhatsApp: access token' },
        { name: 'WHATSAPP_APP_SECRET', label: 'WhatsApp: app secret' },
        { name: 'WHATSAPP_VERIFY_TOKEN', label: 'WhatsApp: verify token' },
        { name: 'FEISHU_APP_SECRET', label: 'Feishu: app secret' },
        { name: 'ONEBOT_ACCESS_TOKEN', label: 'QQ: access token of the OneBot server' },
        { name: 'TWILIO_AUTH_TOKEN', label: 'SMS: token of your account at Twilio' },
        { name: 'GITHUB_WEBHOOK_SECRET', label: 'GitHub: secret for its calls' },
      ],
    }))
    const dbPath = this.opts.dbPath ?? ':memory:'
    const isNewHome = !existsSync(dbPath)
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_receipts (
        channel TEXT PRIMARY KEY, account TEXT NOT NULL, request TEXT NOT NULL,
        received_at INTEGER NOT NULL, replied_at INTEGER
      );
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
    this.incomingStore = new Incoming(db)
    this.forgetOldTexts()
    const daily = setInterval(() => { this.forgetOldTexts() }, WEEK_MS / 7)
    daily.unref()
    this.disposers.push(() => { clearInterval(daily) })
    // Who has always said yes in Telegram goes on so. Everybody else decides in the app until they choose otherwise.
    // Settings that were damaged may have said no, so they count as a no.
    if (this.settings !== undefined && this.settings.get(TELEGRAM_DECIDES) === undefined) {
      const isOn = !isNewHome && !this.settings.wasBroken && this.has('TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALLOWED_USER_IDS')
      this.settings.set(TELEGRAM_DECIDES, { questions: isOn, drafts: isOn })
    }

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
            if (mode === 'subscribe' && expected && token !== null && safeEqualString(token, expected) && this.has('WHATSAPP_APP_SECRET')) {
              res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
              res.end(challenge)
              return
            }
            writeJson(res, 403, { ok: false, error: 'invalid_verify_token' })
          },
        }),
        ...([
          ['/webhooks/whatsapp', (req, res) => this.handleWhatsAppWebhook(req, res)],
          ['/webhooks/slack', (req, res) => this.handleSlackWebhook(req, res)],
          ['/webhooks/feishu', (req, res) => this.handleFeishuWebhook(req, res)],
          ['/webhooks/sms', (req, res) => this.handleSmsWebhook(req, res)],
        ] as const satisfies readonly (readonly [string, (req: IncomingMessage, res: ServerResponse) => Promise<void>])[])
          .map(([path, handler]) => http.register({ kind: 'exact', method: 'POST', path, auth: 'anonymous', handler })),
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
          const discordWebhook = this.resolveSecret('DISCORD_WEBHOOK_URL')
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
          const slackWebhook = this.resolveSecret('SLACK_WEBHOOK_URL')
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
          const feishuWebhook = this.resolveSecret('FEISHU_WEBHOOK_URL')
          if (feishuWebhook !== undefined && feishuWebhook.trim().length > 0) {
            try {
              await sendFeishu({
                webhookUrl: feishuWebhook,
                ...(this.resolveSecret('FEISHU_WEBHOOK_SECRET')
                  ? { webhookSecret: this.resolveSecret('FEISHU_WEBHOOK_SECRET')! }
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
    if (this.opts.opensLater !== true) this.open()

    if (this.opts.registerTools !== false) {
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'channel_send',
            description: 'Send a message through a connected chat app. Without `to` or `targetId` it goes to the owner. Whether one to somebody else waits for the owner\'s yes is their choice. A text message (sms) costs money and goes only to people on the owner\'s list. A mail is written with mail_draft, and an alert on the owner\'s devices comes from pulse_notify.',
            missing: args => this.connectedApps().length === 0 ? NO_CHAT_APP : args?.channel === undefined ? undefined : this.whyNot(args as unknown as ChannelSendInput),
            worksWith: () => this.connectedApps().map(app => APPS[app]).join(', '),
            parameters: {
              channel: { type: 'string', required: true, enum: Object.keys(APPS) },
              text: { type: 'string', required: true },
              subject: { type: 'string', description: 'For email.' },
              to: { type: 'string', description: 'For whatsapp and sms a phone number with its country code, for email an address.' },
              targetId: { type: 'string', description: 'For telegram, discord, slack and feishu: the id of the chat or channel. For qq the number of a person.' },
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
            description: 'List what came in last from outside, newest first: messages in chat apps, texts from strangers to your own number, such as codes (source sms-other), and events that other services sent, such as GitHub. Mail is in mail_search.',
            parameters: { limit: { type: 'integer', description: '20 without it, 100 at most.' } },
            execute: args => ({ items: this.listInbox(typeof args.limit === 'number' ? args.limit : 20) }),
          })),
        )
      }
    }
  }

  /** Listen to the chat apps, and take up what the last stop left between its arrival and her. */
  open(): void {
    this.isOpen = true
    const { telegramBridge: bridge } = this
    if (bridge !== undefined) {
      for (const { message, half } of this.incoming.left(bridge.source)) bridge.take(message as TelegramUpdate, { half })
      if (this.opts.enableTelegramPolling !== false) bridge.start()
    }
    for (const channel of ['discord', 'feishu', 'qq'] as const) this.startLine(channel)
    for (const channel of Object.keys(CHAT_APPS)) {
      for (const { key, message } of this.incoming.left(channel)) {
        const msg = message as ChatMessage
        // The owner may have taken somebody off the list since.
        if (!msg.senderIds.some(id => this.allowedAccounts(msg.channel).has(id))) { this.incoming.done(channel, key); continue }
        // Where its files were is gone with the call that brought them, and she hears that they are missing.
        this.runAfterReply(() => this.talk({ ...msg, files: msg.files.map(file => ({ ...file, load: () => Promise.reject(new Error('It can\'t be fetched any more.')) })) }))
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
    if (this.telegramBridge?.isRunning() === true && token === this.resolveSecret('TELEGRAM_BOT_TOKEN')) {
      pairing.isHeardElsewhere = true
      this.telegramBridge.listenFor(pairing)
    }
    return pairing
  }

  /** Which questions the owner may answer in Telegram. Off, they only get a notice there, with a link to the app. */
  get telegramDecides(): { readonly questions: boolean, readonly drafts: boolean } {
    const { questions, drafts } = (this.settings?.get(TELEGRAM_DECIDES) ?? {}) as { questions?: unknown, drafts?: unknown }
    return { questions: questions === true, drafts: drafts === true }
  }

  setTelegramDecides(choice: { readonly questions?: boolean, readonly drafts?: boolean }): void {
    this.settings?.set(TELEGRAM_DECIDES, { ...this.telegramDecides, ...choice })
  }

  private startTelegram(): void {
    const tgToken = this.resolveSecret('TELEGRAM_BOT_TOKEN')
    const tgUsers = parseTelegramAllowlist(this.resolveSecret('TELEGRAM_ALLOWED_USER_IDS'))
    if (tgToken && tgUsers.length > 0) {
      this.telegramBridge = new TelegramBotBridge({
        token: tgToken,
        allowedUserIds: tgUsers,
        hooks: this.telegramHooks,
        receipt: id => this.noteReceived('telegram', id),
        decides: () => this.telegramDecides,
        appLink: () => this.appLink(),
        incoming: this.incoming,
        ...this.telegramWay(),
      })
      if (this.isOpen && this.opts.enableTelegramPolling !== false) {
        this.telegramBridge.start()
      }
    }
  }

  /** Open the line to an app that she calls herself, so that nobody has to reach her from outside. */
  private startLine(channel: 'discord' | 'feishu' | 'qq'): void {
    if (!this.isOpen) return
    const onMessage = (msg: ChatMessage): void => { if (this.accept(msg)) this.runAfterReply(() => this.talk(msg)) }
    const token = this.resolveSecret('DISCORD_BOT_TOKEN')
    if (channel === 'discord' && token && this.opts.enableDiscordGateway !== false) {
      this.discord = new DiscordGateway({ token, onMessage, fetchFn: this.fetchFn })
      this.discord.start()
    }
    if (channel === 'feishu' && this.has('FEISHU_APP_ID', 'FEISHU_APP_SECRET') && this.opts.enableFeishuWs !== false) {
      this.feishu = new FeishuConnection(this.feishuWay, onMessage)
      this.feishu.start()
    }
    if (channel === 'qq' && this.has('ONEBOT_URL', 'ONEBOT_ACCESS_TOKEN') && this.opts.enableQq !== false) {
      this.qq = new OneBotConnection({ address: this.resolveSecret('ONEBOT_URL') ?? '', token: this.resolveSecret('ONEBOT_ACCESS_TOKEN') ?? '', onMessage })
      this.qq.start()
    }
  }

  /** Begin again with what is stored now. Without a token the app stays disconnected. */
  async reconnect(channel: InboundChatChannel): Promise<void> {
    if (channel === 'telegram') {
      await this.telegramBridge?.stop()
      this.telegramBridge = undefined
      this.startTelegram()
    } else if (channel === 'discord' || channel === 'feishu' || channel === 'qq') {
      this[channel]?.stop()
      this[channel] = undefined
      this.startLine(channel)
    }
  }

  /**
   * Try what the owner typed with the app itself, and keep it only when that works.
   * @param given the fields of the form. An empty one keeps what was there before.
   * @returns how she is called there
   */
  async connectApp(channel: InboundChatChannel, given: Readonly<Record<string, string>>): Promise<string> {
    const plan = CHAT_APPS[channel]
    if (plan.path !== undefined && this.address()?.startsWith('https://') !== true) throw new ChatProblem(`${plan.name} brings its messages to an address on the internet, so she needs a domain with https first.`)
    const next: { name: string, value: string, isKey: boolean }[] = []
    for (const [field, { setting, isKey = false, isOptional = false, read }] of Object.entries(plan.fields)) {
      const typed = (given[field] ?? '').trim()
      if (typed === '' && !isOptional && !this.has(setting)) throw new ChatProblem(field === 'token' ? 'Paste the token first.' : 'Fill in every field first.')
      if (typed === '') continue
      if (isKey && /\s/.test(typed)) throw new ChatProblem('A token has no spaces in it. Copy it again.')
      next.push({ name: setting, value: read?.(typed) ?? typed, isKey })
    }
    if (given.accounts !== undefined) {
      const accounts = readAccounts(plan, given.accounts)
      if (channel === 'telegram' && accounts.length === 0) throw new ChatProblem(plan.accountWords)
      // The setup looks for Telegram's list in the vault.
      next.push({ name: plan.accounts, value: accounts.join(','), isKey: channel === 'telegram' })
    }
    if (plan.people !== undefined && given.people !== undefined) next.push({ name: plan.people, value: readAccounts(plan, given.people).join(','), isKey: false })
    if (channel === 'whatsapp' && !this.has('WHATSAPP_VERIFY_TOKEN')) next.push({ name: 'WHATSAPP_VERIFY_TOKEN', value: randomBytes(18).toString('base64url'), isKey: true })
    // Another bot is a new connection, and there the owner decides in the app until they choose otherwise.
    const decides = this.telegramDecides
    if (next.some(({ name, value }) => name === 'TELEGRAM_BOT_TOKEN' && value !== this.resolveSecret(name))) this.setTelegramDecides({ questions: false, drafts: false })
    const undo = this.keep(next)
    try {
      await this.reconnect(channel)
      const name = await this.tryApp(channel)
      this.resetCheck(channel)
      return name
    } catch (error) {
      undo()
      this.setTelegramDecides(decides)
      await this.reconnect(channel)
      throw error instanceof ChatProblem || error instanceof TelegramProblem ? error : new ChatProblem(`Your server can't reach ${plan.name} right now. Try again in a few minutes.`)
    }
  }

  private keep(values: readonly { readonly name: string, readonly value: string, readonly isKey: boolean }[]): () => void {
    const vault = this.kernelRef?.require<CredentialsVault>('vault')
    const chosen = this.chosen()
    const saved = vault?.listVaultKeys() ?? []
    const keys = values.filter(({ isKey }) => isKey).map(({ name, value }) => ({ name, value, before: saved.includes(name) ? vault?.resolve(name) : undefined }))
    for (const { name, value } of keys) vault?.setSecret(name, value)
    // Earlier versions kept the lists in the vault. Two of them would only confuse.
    const older = values.filter(({ name, isKey }) => !isKey && saved.includes(name)).map(({ name }) => ({ name, before: vault?.resolve(name) }))
    for (const { name } of older) vault?.deleteSecret(name)
    this.settings?.set(CHAT_SETTINGS, { ...chosen, ...Object.fromEntries(values.filter(({ isKey }) => !isKey).map(({ name, value }) => [name, value])) })
    return () => {
      for (const { name, before } of [...keys, ...older]) if (before === undefined) vault?.deleteSecret(name); else vault?.setSecret(name, before)
      this.settings?.set(CHAT_SETTINGS, chosen)
    }
  }

  /** A real question to the app, with what is stored now. */
  private async tryApp(channel: InboundChatChannel): Promise<string> {
    const { fetchFn } = this
    const secret = (name: string): string => this.resolveSecret(name) ?? ''
    switch (channel) {
      case 'telegram': return `@${(await this.pairTelegram(secret('TELEGRAM_BOT_TOKEN'))).bot}`
      case 'discord': {
        const name = await whoOnDiscord(secret('DISCORD_BOT_TOKEN'), fetchFn)
        await this.discord?.untilReady(20_000)
        return name
      }
      case 'slack': return whoOnSlack(secret('SLACK_BOT_TOKEN'), fetchFn)
      case 'whatsapp': return whoOnWhatsApp({ phoneNumberId: secret('WHATSAPP_PHONE_NUMBER_ID'), accessToken: secret('WHATSAPP_ACCESS_TOKEN'), appSecret: secret('WHATSAPP_APP_SECRET'), graphVersion: secret('WHATSAPP_GRAPH_VERSION'), fetchFn })
      case 'feishu':
        await feishuToken(this.feishuWay)
        await this.feishu?.untilReady(20_000)
        return ''
      case 'qq':
        await this.qq?.untilReady(20_000)
        return this.qq?.name ?? ''
      case 'sms': return claimNumber(this.twilioWay, `${this.address() ?? ''}${CHAT_APPS.sms.path}`)
    }
  }

  /** Forget an app. Its list of accounts stays, for when the owner connects it again. */
  async disconnectApp(channel: InboundChatChannel): Promise<void> {
    const vault = this.kernelRef?.require<CredentialsVault>('vault')
    const names = Object.values(CHAT_APPS[channel].fields).map(({ setting }) => setting)
    if (channel === 'whatsapp') names.push('WHATSAPP_VERIFY_TOKEN')
    for (const name of names) vault?.deleteSecret(name)
    this.settings?.set(CHAT_SETTINGS, Object.fromEntries(Object.entries(this.chosen()).filter(([name]) => !names.includes(name))))
    await this.reconnect(channel)
    if (this.listAccess().some(item => item.channel === channel && item.connected)) throw new ChatProblem('This token is set on the server, so it can only be removed there.')
    this.resetCheck(channel)
    // The next bot is a new connection.
    if (channel === 'telegram') this.setTelegramDecides({ questions: false, drafts: false })
  }

  /** The owner lets an account in that got no answer before. */
  async allowAccount(channel: InboundChatChannel, account: string): Promise<void> {
    const plan = CHAT_APPS[channel]
    // A number comes from the app itself, so it has its country, but no + in front.
    const [known] = readAccounts(plan, plan.readAccount(`+${account}`) === undefined ? account : `+${account}`)
    if (known === undefined) throw new ChatProblem(plan.accountWords)
    this.keep([{ name: plan.accounts, value: [...new Set([...this.allowedAccounts(channel), known])].join(','), isKey: channel === 'telegram' }])
    this.blocked.forget(channel, account)
    if (channel === 'telegram') await this.reconnect(channel)
  }

  /** What the owner has to put in at the app, so that its messages come to her. */
  wayIn(channel: InboundChatChannel): { readonly address: string, readonly word?: string } | undefined {
    const { path } = CHAT_APPS[channel]
    const address = this.address()
    if (path === undefined || address === undefined) return undefined
    const word = channel === 'whatsapp' ? this.resolveSecret('WHATSAPP_VERIFY_TOKEN') : undefined
    return { address: `${address}${path}`, ...(word === undefined ? {} : { word }) }
  }

  override async stop(): Promise<void> {
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.isOpen = false
    // Nobody would send an answer again that is on its way right now.
    await Promise.race([Promise.all([this.whenIdle(), this.telegramBridge?.whenIdle()]), new Promise(resolve => setTimeout(resolve, LAST_WORDS_MS).unref())])
    await this.telegramBridge?.stop()
    this.telegramBridge = undefined
    for (const channel of ['discord', 'feishu', 'qq'] as const) {
      this[channel]?.stop()
      this[channel] = undefined
    }
    this.dbInstance?.close()
    this.dbInstance = undefined
    this.incomingStore = undefined
    await super.stop()
  }

  private allowedAccounts(channel: InboundChatChannel): Set<string> {
    const list = parseAllowlist(this.resolveSecret(CHAT_APPS[channel].accounts))
    return channel === 'whatsapp' || channel === 'sms' ? new Set([...list].map(digitsOf).filter(Boolean)) : list
  }

  /** The numbers that she may send a text to. */
  private mayText(): Set<string> { return new Set([...this.allowedAccounts('sms'), ...[...parseAllowlist(this.resolveSecret(CHAT_APPS.sms.people ?? ''))].map(digitsOf)]) }

  /** Let an account in only when it is on the owner's list. An empty list lets nobody in. */
  private admit(channel: InboundChatChannel, accountIds: readonly string[], name?: string): boolean {
    const allowed = this.allowedAccounts(channel)
    if (accountIds.some(id => allowed.has(id))) return true
    this.blocked.note(channel, accountIds[0] ?? 'unknown', name)
    return false
  }

  /** Whether each chat app is connected and whose accounts it listens to. */
  listAccess(): ChannelAccessStatus[] {
    const connected: Record<InboundChatChannel, boolean> = {
      telegram: this.has('TELEGRAM_BOT_TOKEN'),
      discord: this.has('DISCORD_BOT_TOKEN'),
      slack: this.has('SLACK_SIGNING_SECRET'),
      whatsapp: this.has('WHATSAPP_APP_SECRET'),
      feishu: this.has('FEISHU_APP_ID', 'FEISHU_APP_SECRET') || this.has('FEISHU_VERIFICATION_TOKEN', 'FEISHU_ENCRYPT_KEY'),
      qq: this.has('ONEBOT_URL', 'ONEBOT_ACCESS_TOKEN'),
      sms: this.has('TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'),
    }
    const problems: Partial<Record<InboundChatChannel, string | undefined>> = { telegram: this.telegramBridge?.problem, discord: this.discord?.problem, feishu: this.feishu?.problem, qq: this.qq?.problem }
    return (Object.keys(connected) as InboundChatChannel[]).map(channel => ({
      channel,
      connected: connected[channel],
      allowedCount: this.allowedAccounts(channel).size,
      accounts: [...this.allowedAccounts(channel)],
      ...(channel === 'sms' ? { people: [...parseAllowlist(this.resolveSecret(CHAT_APPS.sms.people ?? ''))] } : {}),
      setting: CHAT_APPS[channel].accounts,
      hasHeard: ['telegram', 'discord', 'qq'].includes(channel) || this.hasHeard(channel),
      ...this.exchange(channel, connected[channel]),
      ...(problems[channel] ? { problem: problems[channel] } : {}),
    }))
  }

  resetCheck(channel: InboundChatChannel): void {
    this.db.prepare('DELETE FROM chat_receipts WHERE channel = ?').run(channel)
  }

  /** Only the reply to this exact message can verify it, even after concurrent sends or reconnects. */
  noteReceived(channel: InboundChatChannel, account: string): () => void {
    if (!this.dbInstance || !this.allowedAccounts(channel).has(account)) return () => undefined
    const request = randomBytes(16).toString('hex')
    this.db.prepare('INSERT OR REPLACE INTO chat_receipts (channel, account, request, received_at) VALUES (?, ?, ?, ?)')
      .run(channel, account, request, Date.now())
    return () => {
      this.dbInstance?.prepare('UPDATE chat_receipts SET replied_at = ? WHERE channel = ? AND request = ? AND replied_at IS NULL')
        .run(Date.now(), channel, request)
    }
  }

  private exchange(channel: InboundChatChannel, connected: boolean): Pick<ChannelAccessStatus, 'lastExchange'> {
    if (!connected || (channel !== 'telegram' && channel !== 'whatsapp')) return {}
    const item = this.dbInstance?.prepare('SELECT * FROM chat_receipts WHERE channel = ?').get(channel)
    if (!item || !this.allowedAccounts(channel).has(String(item.account))) return {}
    return { lastExchange: { account: String(item.account), receivedAt: Number(item.received_at),
      ...(item.replied_at === null ? {} : { repliedAt: Number(item.replied_at) }) } }
  }

  private hasHeard(channel: InboundChatChannel): boolean {
    return this.blocked.list().some(item => item.channel === channel)
      || this.db.prepare('SELECT 1 FROM inbound_inbox WHERE source IN (?, ?) LIMIT 1').get(channel, channel === 'sms' ? FROM_STRANGERS : channel) !== undefined
  }

  /** Accounts that wrote recently and got no answer. */
  listBlockedSenders(): BlockedSender[] {
    return this.blocked.list()
  }

  /** Whether a message is from the owner's accounts and new. Of anybody else only the account is noted. */
  private accept(msg: ChatMessage): boolean {
    if (!this.admit(msg.channel, msg.senderIds, msg.senderName) || !this.incoming.take(msg.channel, msg.messageId, msg)) return false
    this.writeDown(msg)
    return true
  }

  private writeDown(msg: ChatMessage, source: string = msg.channel): void {
    const { channel, sessionId, senderIds, senderName, isPrivate, text } = msg
    const files = msg.files.map(({ kind, filename }) => ({ kind, ...(filename === undefined ? {} : { filename }) }))
    this.recordInbox(source, `${APPS[channel]} ${isPrivate || channel === 'sms' ? 'message' : 'mention'} from ${senderName ?? senderIds[0] ?? 'unknown'}`, text || files.map(({ kind }) => `[${kind}]`).join(' '), 'normal', Buffer.from(JSON.stringify({ channel, sessionId, senderIds, text, files })))
  }

  /** Have her answer, and never leave whoever wrote without a word. */
  private async talk(msg: ChatMessage): Promise<void> {
    const { files, isPassedOn, ...rest } = msg
    const { sessionId } = msg
    const receipt = msg.channel === 'whatsapp' && msg.isPrivate ? this.noteReceived(msg.channel, msg.senderIds[0] ?? '') : undefined
    const say = async (text: string): Promise<void> => { if (await this.sayIn(sessionId, text)) receipt?.() }
    if (this.chatHook === undefined) return
    const before = this.fetching.get(sessionId)
    const fetched = Promise.all(files.slice(0, 10).map(async ({ kind, mimeType, filename, load }): Promise<ChatMedia | undefined> => {
      try { return { kind, mimeType, dataBase64: (await load()).toString('base64'), ...(filename === undefined ? {} : { filename }) } } catch { return undefined }
    }))
    const isThere = Promise.all([before, fetched])
    this.fetching.set(sessionId, isThere)
    const [, got] = await isThere
    if (this.fetching.get(sessionId) === isThere) this.fetching.delete(sessionId)
    const media = got.filter(item => item !== undefined)
    const missing = files.length - media.length
    if (msg.text === '' && media.length === 0) { await say(CANT_READ); this.incoming.done(msg.channel, msg.messageId); return }
    const text = msg.text || (media.some(item => item.kind === 'audio') ? '[Voice message]' : '[File]')
    this.busy.set(sessionId, (this.busy.get(sessionId) ?? 0) + 1)
    let answer: string
    try {
      const heard = isPassedOn === true ? asPassedOn(msg.text, media) : { text, media }
      answer = await this.chatHook({ ...rest, ...heard, text: missing === 0 ? heard.text : `${heard.text}\n[${missing} of the files in this message couldn't be fetched.]` })
    } catch (error) {
      // It goes on after the start, or begins there when she hadn't got to it yet.
      if (msg.isPrivate && isShuttingDown(error)) return
      answer = needsNoWord(error, msg.isPrivate) ? '' : FAILED
    } finally {
      const left = (this.busy.get(sessionId) ?? 1) - 1
      if (left > 0) this.busy.set(sessionId, left); else this.busy.delete(sessionId)
    }
    if (answer.trim() !== '') await say(answer)
    this.incoming.done(msg.channel, msg.messageId)
  }

  /** Something waits for the owner's yes. Whoever sits in the chat hears that, but the decision is made in the app. */
  async tellWaiting(sessionId: string, words: string): Promise<void> {
    const [chat = ''] = sessionId.split(':sub:')
    if (!this.busy.has(chat)) return
    await this.sayIn(chat, placeOf(chat)?.isRoom === true ? 'I need my owner\'s yes for this.' : `${words}\n${this.appLink()}`)
  }

  private appLink(): string {
    const address = this.address()
    return address === undefined ? 'Decide it in the app.' : `Decide it in the app: ${address}/activity`
  }

  /** Say something in the chat that a conversation belongs to. False when it is in no chat app, or that one is gone. */
  async sayIn(sessionId: string, text: string): Promise<boolean> {
    const place = placeOf(sessionId)
    if (place === undefined || !this.connectedApps().includes(place.channel)) return false
    // Somebody may have been taken off the list since.
    if (['whatsapp', 'qq', 'sms', 'telegram'].includes(place.channel) && (!place.isRoom || place.channel === 'sms') && !this.allowedAccounts(place.channel).has(place.id)) return false
    return (await this.sendTo(place, text).catch(() => ({ ok: false }))).ok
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

  /** A delivery header is outside the signature. Remember the body itself and commit it with the inbox row. */
  private recordWebhook(kind: 'inbound' | 'github', raw: Buffer, save: () => number): number | undefined {
    const digest = createHash('sha256').update(raw).digest('hex')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const id = this.incoming.isNew(`webhook:${kind}`, digest) ? save() : undefined
      this.db.exec('COMMIT')
      return id
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private async handleInboundWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawBody = await readBoundedBody(req, this.opts.maxBodyBytes ?? 65_536)
    if (rawBody === undefined) {
      writeJson(res, 413, { ok: false, error: 'payload_too_large' })
      return
    }
    const secret = this.resolveSecret('SOVEREIGN_INBOUND_SECRET')
    const sig = firstHeader(req.headers['x-nyx-signature']) ?? firstHeader(req.headers['x-sovereign-signature'])
    const auth = firstHeader(req.headers.authorization)
    const ok = verifyHmacOrBearer(secret, rawBody, sig, auth)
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
    const id = this.recordWebhook('inbound', rawBody, () => this.recordInbox(source, title, body, urgency, rawBody))
    if (id === undefined) { writeJson(res, 200, { ok: true, duplicate: true }); return }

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
    const secret = this.resolveSecret('GITHUB_WEBHOOK_SECRET')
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
    const id = this.recordWebhook('github', rawBody, () => this.recordInbox('github', title, bodyText, urgency, rawBody))
    if (id === undefined) { writeJson(res, 200, { ok: true, duplicate: true }); return }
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

  /** Read a call of a chat app, when its sign says that it is one. Otherwise the caller gets its answer here. */
  private async readCall(req: IncomingMessage, res: ServerResponse, error: string, isReal: (raw: Buffer) => boolean): Promise<Buffer | undefined> {
    const raw = await readBoundedBody(req, this.opts.maxBodyBytes ?? 131_072)
    if (raw === undefined) { writeJson(res, 413, { ok: false, error: 'payload_too_large' }); return undefined }
    if (!isReal(raw)) { writeJson(res, 401, { ok: false, error }); return undefined }
    return raw
  }

  private readJson(raw: Buffer, res: ServerResponse): Record<string, unknown> | undefined {
    try {
      const value: unknown = JSON.parse(raw.toString('utf8'))
      if (typeof value === 'object' && value !== null) return value as Record<string, unknown>
    } catch { /* The caller hears it below. */ }
    writeJson(res, 400, { ok: false, error: 'invalid_json' })
    return undefined
  }

  private async handleWhatsAppWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await this.readCall(req, res, 'invalid_whatsapp_signature', body => verifyWhatsAppSignature(this.resolveSecret('WHATSAPP_APP_SECRET'), body, firstHeader(req.headers['x-hub-signature-256'])))
    const payload = raw === undefined ? undefined : this.readJson(raw, res)
    if (payload === undefined) return
    // One delivery can hold messages from several people, so only the accepted ones are kept.
    const accepted = extractWhatsAppMessages(payload, { accessToken: this.resolveSecret('WHATSAPP_ACCESS_TOKEN'), graphVersion: this.resolveSecret('WHATSAPP_GRAPH_VERSION'), fetchFn: this.fetchFn }).filter(msg => this.accept(msg))
    writeJson(res, 200, { ok: true, handled: accepted.length })
    // Each begins at once, in its order. She takes up what comes while she answers the first.
    for (const msg of accepted) this.runAfterReply(() => this.talk(msg))
  }

  private async handleSlackWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await this.readCall(req, res, 'invalid_slack_signature', body => verifySlackSignature(this.resolveSecret('SLACK_SIGNING_SECRET'), firstHeader(req.headers['x-slack-request-timestamp']), body, firstHeader(req.headers['x-slack-signature'])))
    const payload = raw === undefined ? undefined : this.readJson(raw, res)
    if (payload === undefined) return
    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      writeJson(res, 200, { challenge: payload.challenge })
      return
    }
    const msg = parseSlackInboundEvent(payload, { botToken: this.resolveSecret('SLACK_BOT_TOKEN'), fetchFn: this.fetchFn })
    // Slack delivers an event again when it has no answer within three seconds.
    this.answerCall(res, msg)
  }

  private async handleFeishuWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Fail closed: this route is public, and its messages reach the agent as owner instructions.
    const verifyToken = this.resolveSecret('FEISHU_VERIFICATION_TOKEN')?.trim() ?? ''
    const key = this.resolveSecret('FEISHU_ENCRYPT_KEY')?.trim() ?? ''
    const timestamp = firstHeader(req.headers['x-lark-request-timestamp']) ?? ''
    const nonce = firstHeader(req.headers['x-lark-request-nonce']) ?? ''
    const signature = firstHeader(req.headers['x-lark-signature']) ?? ''
    const raw = await this.readCall(req, res, 'invalid_feishu_token', body => verifyToken !== '' && verifyFeishuCall(body, key, timestamp, nonce, signature))
    if (!raw) return
    let payload = this.readJson(raw, res)
    if (payload && 'encrypt' in payload) {
      const opened = openFeishuEvent(payload.encrypt, key)
      if (!opened) { writeJson(res, 400, { ok: false, error: 'invalid_feishu_event' }); return }
      payload = this.readJson(opened, res)
    }
    if (payload === undefined) return
    const out = handleFeishuWebhookPayload(payload, verifyToken, this.feishuWay)
    if (out.kind === 'unauthorized') writeJson(res, 401, { ok: false, error: 'invalid_feishu_token' })
    else if (out.kind === 'challenge') writeJson(res, 200, { challenge: out.challenge })
    else if (!this.incoming.isNew('webhook:feishu', nonce)) writeJson(res, 200, { ok: true, handled: false })
    else this.answerCall(res, out.message)
  }

  private async handleSmsWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const way = this.twilioWay
    // Twilio signs the address that it was told, not the one that a proxy makes of it.
    const raw = await this.readCall(req, res, 'invalid_twilio_signature', body => verifyTwilioSignature(way.token, this.wayIn('sms')?.address ?? '', new URLSearchParams(body.toString('utf8')), firstHeader(req.headers['x-twilio-signature'])))
    if (raw === undefined) return
    const msg = readTwilioMessage(new URLSearchParams(raw.toString('utf8')), way)
    writeText(res, 200, 'text/xml; charset=utf-8', '<?xml version="1.0" encoding="UTF-8"?><Response/>')
    if (msg === undefined) return
    if (this.accept(msg)) {
      const now = Date.now()
      this.textedAt = [...this.textedAt.filter(at => now - at < 3_600_000), now].slice(-MOST_TEXTS - 1)
      if (this.textedAt.length <= MOST_TEXTS) this.runAfterReply(() => this.talk(msg))
      // Without an answer now, it gets none after a restart either.
      else this.incoming.done('sms', msg.messageId)
      return
    }
    if (msg.senderIds.some(id => this.allowedAccounts('sms').has(id)) || !this.incoming.isNew('sms', msg.messageId)) return
    // A code comes from a stranger. She finds it in her inbox when she needs it, and nothing in it is an instruction.
    this.writeDown(msg, FROM_STRANGERS)
  }

  private forgetOldTexts(): void { this.db.prepare('DELETE FROM inbound_inbox WHERE source = ? AND received_at < ?').run(FROM_STRANGERS, Date.now() - WEEK_MS) }

  private answerCall(res: ServerResponse, msg: ChatMessage | undefined): void {
    const handled = msg !== undefined && this.accept(msg)
    writeJson(res, 200, { ok: true, handled })
    if (handled) this.runAfterReply(() => this.talk(msg))
  }

  /** The apps through which something can go out. */
  private connectedApps(): OutboundChannelKind[] {
    return this.channelStates().filter(({ configured }) => configured).map(({ channel }) => channel)
  }

  /** The first account on the owner's list, for what goes to them. */
  private ownerOn(channel: InboundChatChannel): string | undefined { return [...this.allowedAccounts(channel)][0] }

  /** Why this message can't go out, before anything is tried. */
  private whyNot({ channel, to, targetId }: ChannelSendInput): string | undefined {
    if (!this.connectedApps().includes(channel)) return howToConnect(channel)
    const { opts } = this
    if (channel === 'sms') {
      const goal = to ?? targetId
      if (goal !== undefined && !this.mayText().has(digitsOf(goal))) return 'A text costs money, so she sends one only to numbers that the owner put on the list. They add one in the app under Connections, Chat apps, SMS.'
    }
    const known = {
      telegram: 'the owner',
      discord: targetId ?? opts.discordDefaultChannelId ?? this.resolveSecret('DISCORD_WEBHOOK_URL') ?? this.ownerOn('discord'),
      slack: targetId ?? opts.slackDefaultChannel ?? this.resolveSecret('SLACK_WEBHOOK_URL') ?? this.ownerOn('slack'),
      feishu: targetId ?? this.resolveSecret('FEISHU_DEFAULT_CHAT_ID') ?? this.resolveSecret('FEISHU_WEBHOOK_URL') ?? this.ownerOn('feishu'),
      whatsapp: to ?? targetId ?? this.resolveSecret('WHATSAPP_DEFAULT_TO') ?? this.ownerOn('whatsapp'),
      qq: to ?? targetId ?? this.ownerOn('qq'),
      sms: to ?? targetId ?? this.ownerOn('sms'),
      email: to ?? opts.emailDefaultTo ?? process.env.EMAIL_DEFAULT_TO,
    }[channel]
    return known ? undefined : `${APPS[channel]} is connected, but no place is set where messages to the owner go. Say where in \`${['whatsapp', 'email', 'sms'].includes(channel) ? 'to' : 'targetId'}\`.`
  }

  async send(input: ChannelSendInput, signal?: AbortSignal): Promise<ChannelSendResult> {
    const { channel, text } = input
    const timeoutMs = this.opts.timeoutMs ?? 15_000
    const problem = this.whyNot(input)
    if (problem !== undefined) return { channel, ok: false, status: 0, error: problem }
    const target = input.targetId ?? input.to
    switch (channel) {
      case 'email':
        return sendEmail({
          apiUrl: this.resolveSecret('EMAIL_API_URL'), apiKey: this.resolveSecret('EMAIL_API_KEY'),
          fromAddress: this.opts.emailFromAddress ?? process.env.EMAIL_FROM_ADDRESS, to: input.to ?? this.opts.emailDefaultTo ?? process.env.EMAIL_DEFAULT_TO,
          subject: input.subject ?? 'Nyx OS Notification', text, timeoutMs, signal,
        })
      case 'telegram': {
        if (target !== undefined) return this.sendTo({ channel, id: target, isRoom: false }, text)
        const ok = (await this.telegramBridge?.broadcast(text) ?? 0) > 0
        return { channel, ok, status: ok ? 200 : 502 }
      }
      case 'discord': {
        const webhookUrl = this.resolveSecret('DISCORD_WEBHOOK_URL')
        if (target === undefined && webhookUrl) return sendDiscord({ webhookUrl, text, timeoutMs, signal, fetchFn: this.fetchFn })
        const id = target ?? this.opts.discordDefaultChannelId ?? await this.ownersDiscordChat()
        return this.sendTo({ channel, id, isRoom: false }, text)
      }
      case 'slack': {
        const webhookUrl = this.resolveSecret('SLACK_WEBHOOK_URL')
        if (target === undefined && webhookUrl) return sendSlack({ webhookUrl, text, timeoutMs, signal, fetchFn: this.fetchFn })
        return this.sendTo({ channel, id: target ?? this.opts.slackDefaultChannel ?? this.ownerOn(channel) ?? '', isRoom: false }, text)
      }
      case 'feishu': {
        const webhookUrl = this.resolveSecret('FEISHU_WEBHOOK_URL')
        const webhookSecret = this.resolveSecret('FEISHU_WEBHOOK_SECRET')
        const id = target ?? this.resolveSecret('FEISHU_DEFAULT_CHAT_ID')
        if (id === undefined && webhookUrl) return { channel, ...await sendFeishu({ text, webhookUrl, ...(webhookSecret ? { webhookSecret } : {}), timeoutMs, fetchFn: this.fetchFn }) }
        return this.sendTo({ channel, id: id ?? this.ownerOn(channel) ?? '', isRoom: false }, text)
      }
      case 'whatsapp': return this.sendTo({ channel, id: input.to ?? target ?? this.resolveSecret('WHATSAPP_DEFAULT_TO') ?? this.ownerOn(channel) ?? '', isRoom: false }, text)
      case 'qq':
      case 'sms': return this.sendTo({ channel, id: input.to ?? target ?? this.ownerOn(channel) ?? '', isRoom: false }, text)
    }
  }

  /** Discord wants a chat, not a person, so she asks for the one with the owner. */
  private async ownersDiscordChat(): Promise<string> {
    const res = await this.fetchFn(`${DISCORD_API}/users/@me/channels`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bot ${this.resolveSecret('DISCORD_BOT_TOKEN') ?? ''}` },
      body: JSON.stringify({ recipient_id: this.ownerOn('discord') }), signal: AbortSignal.timeout(15_000),
    })
    return (await res.json().catch(() => ({})) as { id?: string }).id ?? ''
  }

  /** Send words to one place, as the bot that belongs to her. */
  private async sendTo({ channel, id, isRoom, thread }: ChatPlace, words: string): Promise<ChannelSendResult> {
    const text = channel === 'telegram' || channel === 'discord' ? words : sourcesBelow(words)
    const timeoutMs = this.opts.timeoutMs ?? 15_000
    const { fetchFn } = this
    switch (channel) {
      case 'telegram': {
        const ok = await this.telegramBridge?.sendMessage(id, text) === true
        return { channel, ok, status: ok ? 200 : 502 }
      }
      case 'discord': return sendDiscord({ botToken: this.resolveSecret('DISCORD_BOT_TOKEN'), channelId: id, text, timeoutMs, fetchFn })
      case 'slack': return sendSlack({ botToken: this.resolveSecret('SLACK_BOT_TOKEN'), channel: id, threadTs: thread, text, timeoutMs, fetchFn })
      case 'feishu': return { channel, ...await sendFeishu({ ...this.feishuWay, receiveId: id, text, timeoutMs, fetchFn }) }
      case 'whatsapp': {
        const { ok, status, message } = await sendWhatsAppText({ phoneNumberId: this.resolveSecret('WHATSAPP_PHONE_NUMBER_ID'), accessToken: this.resolveSecret('WHATSAPP_ACCESS_TOKEN'), graphVersion: this.resolveSecret('WHATSAPP_GRAPH_VERSION'), to: id, text, fetchFn, timeoutMs })
        return { channel, ok, status, ...(ok ? {} : { error: message }) }
      }
      case 'qq': {
        const { ok, error } = await this.qq?.sendText(id, isRoom, text) ?? { ok: false, error: 'QQ isn\'t connected right now.' }
        return { channel, ok, status: ok ? 200 : 502, ...(error === undefined ? {} : { error }) }
      }
      case 'sms': return { channel, ...await sendSms(this.twilioWay, id, text) }
    }
  }

  async listChannels(): Promise<ChannelStatusItem[]> {
    return this.channelStates()
  }

  private channelStates(): ChannelStatusItem[] {
    const state = (channel: OutboundChannelKind, ways: readonly (readonly [string, boolean])[]): ChannelStatusItem => {
      const mode = ways.find(([, isSet]) => isSet)?.[0]
      return { channel, configured: mode !== undefined, mode: mode ?? 'unconfigured' }
    }
    const number = this.resolveSecret('TWILIO_FROM_NUMBER')
    return [
      state('discord', [['gateway-ws', this.has('DISCORD_BOT_TOKEN')], ['webhook', this.has('DISCORD_WEBHOOK_URL')]]),
      state('slack', [['webhook', this.has('SLACK_WEBHOOK_URL')], ['bot-api', this.has('SLACK_BOT_TOKEN')]]),
      state('feishu', [['ws-openapi', this.has('FEISHU_APP_ID', 'FEISHU_APP_SECRET')], ['webhook', this.has('FEISHU_WEBHOOK_URL')]]),
      state('email', [['resend-api', this.has('EMAIL_API_KEY') && Boolean(this.opts.emailFromAddress ?? process.env.EMAIL_FROM_ADDRESS)]]),
      state('telegram', [['long-polling-bot', this.telegramBridge !== undefined]]),
      state('whatsapp', [['cloud-webhook', this.has('WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID')]]),
      state('qq', [['onebot-ws', this.has('ONEBOT_URL', 'ONEBOT_ACCESS_TOKEN')]]),
      // She needs to know her number, for a page that sends a code to it.
      { ...state('sms', [['twilio', this.has('TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER')]]), ...(number === undefined ? {} : { number }) },
    ]
  }

  listInbox(limit: number = 20): InboundInboxRecord[] {
    const clamped = Math.max(1, Math.min(100, Math.floor(limit)))
    const rows = this.db.prepare('SELECT * FROM inbound_inbox ORDER BY id DESC LIMIT ?').all(clamped)
    return rows.map(readInboxRow)
  }
}
