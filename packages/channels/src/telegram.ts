/**
 * Native zero-dependency Node 24 Telegram Bot long-polling bridge with owner allowlist,
 * conversational agent hook, slash commands, Pulse push delivery, and inline Sentinel approvals.
 * @module @nyx-os/channels/telegram
 */

import type { ApprovalDecisionAction, PendingImApproval } from '@nyx-os/sentinel'
import { CANT_READ, asPassedOn, isShuttingDown, needsNoWord, type ChatMedia } from './chat.ts'
import type { Incoming } from './incoming.ts'
import { Backoff } from './live-connection.ts'
import { splitMessage } from './pieces.ts'
import type { TelegramPairing } from './telegram-pairing.ts'
import { toTelegramHtml } from './telegram-html.ts'

/** What a draft would really send, one line for each part. The owner decides on these words. */
function describePayload(payloadJson: string): string[] {
  let parts: string[]
  try {
    parts = Object.entries(JSON.parse(payloadJson) as Record<string, unknown>)
      .map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
  } catch {
    parts = [payloadJson]
  }
  const whole = parts.join('\n')
  return whole.length <= 3000 ? [whole] : [whole.slice(0, 3000), '', 'This is only the start. Read the whole text in the app, under Activity, before you decide.']
}

export type TelegramMediaItem = ChatMedia

export interface TelegramUpdate {
  readonly update_id: number
  readonly message?: {
    readonly message_id: number
    readonly chat: { readonly id: number }
    readonly from?: { readonly id: number; readonly username?: string }
    readonly text?: string
    readonly caption?: string
    readonly voice?: { readonly file_id: string; readonly mime_type?: string }
    readonly audio?: { readonly file_id: string; readonly mime_type?: string; readonly file_name?: string }
    readonly photo?: readonly { readonly file_id: string; readonly width: number; readonly height: number }[]
    readonly document?: { readonly file_id: string; readonly mime_type?: string; readonly file_name?: string }
    /** Who wrote it first, when it was passed on. */
    readonly forward_origin?: object
  }
  readonly callback_query?: {
    readonly id: string
    readonly from: { readonly id: number; readonly username?: string }
    readonly data?: string
    readonly message?: { readonly message_id: number; readonly chat: { readonly id: number } }
  }
}

export interface TelegramBridgeHooks {
  readonly onMessage?: (ctx: {
    readonly chatId: string
    readonly userId: string
    /** The owner's own chat with the bot. Anything else is a group that other people read. */
    readonly isPrivate: boolean
    readonly text: string
    readonly media: readonly TelegramMediaItem[]
    /** Names the message, so that it is answered once, also when it comes again after a restart. */
    readonly key: string
    readonly onProgressDelta?: (fullTextSoFar: string) => Promise<void>
  }) => Promise<string>
  readonly onCommand?: (ctx: {
    readonly chatId: string
    readonly userId: string
    readonly isPrivate: boolean
    readonly command: string
    readonly arg: string
  }) => Promise<string>
  readonly onApprovalDecision?: (code: string, action: ApprovalDecisionAction, actor: string) => boolean
  readonly onDraftDecision?: (draftId: string, decision: 'approve' | 'reject', actor: string) => Promise<boolean> | boolean
  readonly onStopSession?: (chatId: string) => boolean
}

export interface TelegramBridgeOptions {
  readonly token: string
  readonly allowedUserIds: readonly string[]
  readonly apiBaseUrl?: string
  readonly pollTimeoutSec?: number
  /** How long to wait after the first poll that failed. Each further one takes longer. */
  readonly retryDelayMs?: number
  readonly fetchFn?: typeof fetch
  readonly hooks?: TelegramBridgeHooks
  readonly receipt?: (account: string) => () => void
  /** Where a message stands until she has it. Telegram brings each only once. */
  readonly incoming?: Incoming
  /** Which questions the owner may answer here. The others only bring a notice. Without it, all of them. */
  readonly decides?: () => { readonly questions: boolean, readonly drafts: boolean }
  /** The words with the way to the app. */
  readonly appLink?: () => string
}

/** Parse comma-separated numeric/string Telegram user IDs into a clean array. */
export function parseTelegramAllowlist(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) return []
  return raw
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0)
}

/**
 * Self-contained Telegram Bot API bridge using native `fetch` long-polling.
 * Rejects all messages and callbacks from users outside `allowedUserIds`.
 */
/** Telegram takes 4096 characters after the format is read. A little less leaves room for signs that count double. */
const TELEGRAM_LIMIT = 3900

export class TelegramBotBridge {
  private readonly receipt: TelegramBridgeOptions['receipt']
  private readonly token: string
  private readonly allowedUsers: Set<string>
  private readonly apiBase: string
  private readonly pollTimeoutSec: number
  private readonly backoff: Backoff
  private readonly decides: () => { readonly questions: boolean, readonly drafts: boolean }
  private readonly appLink: () => string
  /** Why nothing comes in right now, for the owner. */
  problem = ''
  private readonly fetchImpl: typeof fetch
  private hooks: TelegramBridgeHooks
  private readonly knownChatIds = new Set<string>()
  private readonly incoming: Incoming | undefined
  private readonly inFlight = new Set<Promise<void>>()
  /** Every bot counts its messages by itself. */
  readonly source: string
  private offset = 0
  /** While the owner connects one more account with this bot. */
  private pairing: TelegramPairing | undefined
  private running = false
  private abortController: AbortController | undefined
  private loopPromise: Promise<void> | undefined

  constructor(options: TelegramBridgeOptions) {
    this.token = options.token.trim()
    this.source = `telegram-${this.token.split(':')[0] ?? ''}`
    this.incoming = options.incoming
    this.allowedUsers = new Set(options.allowedUserIds.map(id => id.trim()).filter(Boolean))
    this.apiBase = (options.apiBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '')
    this.pollTimeoutSec = options.pollTimeoutSec ?? 25
    this.backoff = new Backoff(options.retryDelayMs)
    this.decides = options.decides ?? (() => ({ questions: true, drafts: true }))
    this.appLink = options.appLink ?? (() => 'Decide it in the app.')
    this.fetchImpl = options.fetchFn ?? fetch
    this.receipt = options.receipt
    this.hooks = options.hooks ?? {}
    for (const id of this.allowedUsers) {
      // A private chat has the same id as the user. Group ids are negative and never get alerts or approvals.
      if (/^\d+$/.test(id)) this.knownChatIds.add(id)
    }
  }

  setHooks(hooks: TelegramBridgeHooks): void {
    this.hooks = { ...this.hooks, ...hooks }
  }

  listenFor(pairing: TelegramPairing): void { this.pairing = pairing }

  isRunning(): boolean {
    return this.running
  }

  start(): void {
    if (this.running || this.token.length === 0) return
    this.running = true
    this.abortController = new AbortController()
    this.loopPromise = this.pollLoop(this.abortController.signal)
  }

  async stop(): Promise<void> {
    this.running = false
    this.abortController?.abort()
    this.abortController = undefined
    if (this.loopPromise !== undefined) {
      try {
        await this.loopPromise
      } catch {
        // Abort during shutdown is expected.
      }
      this.loopPromise = undefined
    }
  }

  private apiUrl(method: string): string {
    return `${this.apiBase}/bot${this.token}/${method}`
  }

  private isAllowed(userId: string): boolean {
    if (this.allowedUsers.size === 0) return false
    return this.allowedUsers.has(userId)
  }

  private async callApi(
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; result?: unknown; description?: string }> {
    const res = await this.fetchImpl(this.apiUrl(method), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // Telegram opens the links in a message to show what is behind them, before the owner has seen it.
      body: JSON.stringify(/^(?:sendMessage|editMessageText)$/.test(method) ? { link_preview_options: { is_disabled: true }, ...body } : body),
      ...(signal === undefined ? {} : { signal }),
    })
    const data = await res.json() as { ok?: boolean; result?: unknown; description?: string }
    return {
      ok: res.ok && data.ok !== false,
      ...(data.result === undefined ? {} : { result: data.result }),
      ...(data.description === undefined ? {} : { description: data.description }),
    }
  }

  /** Download a Telegram file attachment into base64 for multimodal LLM/STT processing. */
  async downloadFileBase64(fileId: string): Promise<string | undefined> {
    const info = await this.callApi('getFile', { file_id: fileId }).catch(() => ({ ok: false as const, result: undefined }))
    const filePath = (info.result as { file_path?: string } | undefined)?.file_path
    if (!info.ok || !filePath) return undefined
    const fileRes = await this.fetchImpl(`${this.apiBase}/file/bot${this.token}/${filePath}`, { redirect: 'error', signal: AbortSignal.timeout(60_000) }).catch(() => undefined)
    if (!fileRes || !fileRes.ok) return undefined
    const buf = Buffer.from(await fileRes.arrayBuffer())
    return buf.toString('base64')
  }

  /** Send a text message to a specific Telegram chat and return its message_id when available. */
  async sendMessage(
    chatId: string,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<boolean> {
    const id = await this.sendMessageReturningId(chatId, text, replyMarkup)
    return id !== undefined
  }

  async sendMessageReturningId(
    chatId: string,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<number | undefined> {
    const out = await this.callApi('sendMessage', {
      chat_id: chatId,
      text: text.slice(0, 4096),
      ...(replyMarkup === undefined ? {} : { reply_markup: replyMarkup }),
    })
    if (!out.ok) return undefined
    const msgId = (out.result as { message_id?: number } | undefined)?.message_id
    return typeof msgId === 'number' ? msgId : -1
  }

  async editMessageText(chatId: string, messageId: number, text: string): Promise<boolean> {
    const out = await this.callApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: text.slice(0, 4096),
    }).catch(() => ({ ok: false }))
    return out.ok
  }

  /** Send Markdown as Telegram shows it. If Telegram refuses the format, send the plain text. */
  private async sendFormatted(method: 'sendMessage' | 'editMessageText', target: Record<string, unknown>, text: string): Promise<boolean> {
    try {
      const out = await this.callApi(method, { ...target, text: toTelegramHtml(text), parse_mode: 'HTML' })
      // Do not duplicate a possibly accepted message after an ambiguous network failure.
      return out.ok || (await this.callApi(method, { ...target, text })).ok
    } catch { return false }
  }

  /** Push a notification to every authorized Telegram chat known to the bridge. */
  async broadcast(text: string, replyMarkup?: Record<string, unknown>): Promise<number> {
    let delivered = 0
    for (const chatId of this.knownChatIds) {
      const ok = await this.sendMessage(chatId, text, replyMarkup).catch(() => false)
      if (ok) delivered += 1
    }
    return delivered
  }

  /** Broadcast a Sentinel pending approval card with inline Approve / Trust 30m / Deny buttons. */
  async sendApprovalRequest(approval: PendingImApproval): Promise<number> {
    if (!this.decides().questions) return this.broadcast(`Nyx needs your yes. ${approval.reason}\n${this.appLink()}`)
    const detail = approval.detail
    const text = [
      `Nyx needs your approval [${approval.code}]`,
      approval.reason,
      '',
      `${approval.toolName} ${detail.slice(0, 3000)}`.trim(),
      ...(detail.length > 3000 ? ['', `This is shortened. Read all ${detail.length} characters in the app before you approve.`] : []),
    ].join('\n')
    // The yes to these is signed by a phone or computer that the owner connected with the server.
    if (approval.needsDevice === true) {
      return this.broadcast(`${text}\n\nThis one needs your yes in the app.`, { inline_keyboard: [[{ text: 'Deny', callback_data: `sentinel:deny:${approval.code}` }]] })
    }
    if (approval.toolName === 'browser:hand_over') {
      const site = URL.parse(detail)?.host ?? ''
      return this.broadcast(`Browser needs your attention${site === '' ? '' : `, on ${site}`}\n${approval.reason}\n\nOpen the app: Settings, Browser. The page waits for you there.`, {
        inline_keyboard: [[{ text: 'Done, go on', callback_data: `sentinel:approve:${approval.code}` }, { text: 'I won\'t do this', callback_data: `sentinel:deny:${approval.code}` }]],
      })
    }
    const markup = {
      inline_keyboard: [[
        { text: 'Approve', callback_data: `sentinel:approve:${approval.code}` },
        ...(approval.canTrust === false ? [] : [{ text: 'Trust 30m', callback_data: `sentinel:trust:${approval.code}` }]),
        { text: 'Deny', callback_data: `sentinel:deny:${approval.code}` },
      ]],
    }
    return this.broadcast(text, markup)
  }

  /** Broadcast a Business Draft-and-Approve card with inline Approve & Send / Reject buttons. */
  async sendDraftApprovalRequest(draft: {
    readonly requiresReview?: boolean
    readonly id: string
    readonly kind: string
    readonly title: string
    readonly target: string
    readonly payloadJson: string
  }): Promise<number> {
    if (draft.requiresReview) return this.broadcast(`Check the earlier operation in Nyx before approving a possible duplicate.\n${this.appLink()}`)
    if (!this.decides().drafts) return this.broadcast(`Nyx prepared something that waits for your yes.\n${this.appLink()}`)
    const text = [
      `Draft approval required [${draft.id}]`,
      `Action: ${draft.kind} — ${draft.title}`,
      ...describePayload(draft.payloadJson),
    ].join('\n')
    const markup = {
      inline_keyboard: [[
        { text: 'Approve & Send', callback_data: `draft:approve:${draft.id}` },
        { text: 'Reject', callback_data: `draft:reject:${draft.id}` },
      ]],
    }
    return this.broadcast(text, markup)
  }

  /** Work on an update beside the others. @param left it stood in `incoming` when she started, maybe with half an answer */
  take(update: TelegramUpdate, left?: { readonly half: number | undefined }): void {
    const task = this.handleUpdate(update, left).catch(() => undefined).finally(() => { this.inFlight.delete(task) })
    this.inFlight.add(task)
  }

  /** Wait until every message has been answered. */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all(this.inFlight)
  }

  /** Process one Telegram update (exposed directly for deterministic testing). */
  async handleUpdate(update: TelegramUpdate, left?: { readonly half: number | undefined }): Promise<void> {
    if (left === undefined && update.update_id >= this.offset) {
      this.offset = update.update_id + 1
    }

    if (update.callback_query !== undefined) {
      const cb = update.callback_query
      const userId = String(cb.from.id)
      if (!this.isAllowed(userId)) {
        await this.callApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Unauthorized' }).catch(() => {})
        return
      }
      if (cb.message !== undefined && String(cb.message.chat.id) !== userId) {
        await this.callApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Decide this in our private chat.' }).catch(() => {})
        return
      }
      const data = cb.data ?? ''
      // Buttons from before stay in the chat, also after the owner switched this off.
      if (data.startsWith('sentinel:') && !this.decides().questions || data.startsWith('draft:') && !this.decides().drafts) {
        await this.callApi('answerCallbackQuery', { callback_query_id: cb.id, text: this.appLink().slice(0, 190) }).catch(() => {})
        return
      }
      const sentinelMatch = /^sentinel:(approve|trust|deny):([A-Z0-9]+)$/.exec(data)
      if (sentinelMatch !== null) {
        const action = sentinelMatch[1] as ApprovalDecisionAction
        const code = sentinelMatch[2] as string
        const actor = cb.from.username ? `telegram:${cb.from.username}` : `telegram:${userId}`
        const resolved = this.hooks.onApprovalDecision?.(code, action, actor) ?? false
        await this.callApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: resolved ? `${code}: ${action}` : `${code}: expired or unknown`,
        }).catch(() => {})
        if (cb.message !== undefined) {
          await this.sendMessage(
            String(cb.message.chat.id),
            resolved
              ? `Sentinel [${code}] marked as ${action} by ${actor}.`
              : `Sentinel [${code}] was already resolved or expired.`,
          ).catch(() => {})
        }
        return
      }
      const draftMatch = /^draft:(approve|reject):([A-Za-z0-9_-]+)$/.exec(data)
      if (draftMatch !== null) {
        const decision = draftMatch[1] as 'approve' | 'reject'
        const draftId = draftMatch[2] as string
        const actor = cb.from.username ? `telegram:${cb.from.username}` : `telegram:${userId}`
        let problem = 'It didn\'t work. Look at it in the app, under Activity.'
        const ok = await Promise.resolve(this.hooks.onDraftDecision?.(draftId, decision, actor) ?? false).catch((error: unknown) => {
          problem = error instanceof Error ? error.message : String(error)
          return false
        })
        await this.callApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: (ok ? decision === 'approve' ? 'Done.' : 'Dropped.' : problem).slice(0, 190),
        }).catch(() => {})
        if (cb.message !== undefined) {
          await this.sendMessage(
            String(cb.message.chat.id),
            ok
              ? `Draft [${draftId}] ${decision === 'approve' ? 'approved & executed' : 'rejected'} by ${actor}.`
              : `Draft [${draftId}]: ${problem}`,
          ).catch(() => {})
        }
      }
      return
    }

    const msg = update.message
    if (msg !== undefined && this.pairing?.hear(msg) === true) return
    if (msg === undefined) return
    const userId = msg.from !== undefined ? String(msg.from.id) : String(msg.chat.id)
    if (!this.isAllowed(userId)) return
    const key = String(update.update_id)
    if (left === undefined && this.incoming?.take(this.source, key, update) === false) return
    if (left?.half !== undefined) await this.takeBack(String(msg.chat.id), left.half)
    let isLeft = false
    try {
      await this.hear(msg, userId, key, () => { isLeft = true })
    } finally {
      if (!isLeft) this.incoming?.done(this.source, key)
    }
  }

  /** Half an answer, when the whole one comes after the start as a message of its own. */
  private async takeBack(chatId: string, messageId: number): Promise<void> {
    await this.callApi('deleteMessage', { chat_id: chatId, message_id: messageId }).catch(() => undefined)
  }

  /** @param leave called when she shuts down first, so that the message is taken up again after the start */
  private async hear(msg: NonNullable<TelegramUpdate['message']>, userId: string, key: string, leave: () => void): Promise<void> {
    const chatId = String(msg.chat.id)
    const isPrivate = chatId === userId
    if (isPrivate) this.knownChatIds.add(chatId)
    const rawText = (msg.text ?? msg.caption ?? '').trim()

    // Somebody else wrote what the owner passes on, so it is no command of theirs either.
    const isPassedOn = msg.forward_origin !== undefined
    if (rawText.length > 0 && !isPassedOn) {
      const cmdMatch = /^\/([a-z_]+)(?:@[A-Za-z0-9_]+)?(?:\s+(.*))?$/is.exec(rawText)
      if (cmdMatch !== null) {
        const command = (cmdMatch[1] ?? '').toLowerCase()
        const arg = (cmdMatch[2] ?? '').trim()
        if (command === 'stop') {
          const stopped = this.hooks.onStopSession?.(chatId) ?? false
          await this.sendMessage(chatId, stopped ? 'Stopped active run.' : 'No active run to stop.')
          return
        }
        if (!isPrivate && ['approve', 'trust', 'deny'].includes(command)) {
          await this.sendMessage(chatId, 'Decide this in our private chat.')
          return
        }
        if (['approve', 'trust', 'deny'].includes(command) && !this.decides().questions) {
          await this.sendMessage(chatId, this.appLink())
          return
        }
        if ((command === 'approve' || command === 'trust' || command === 'deny') && arg.length > 0) {
          const actor = msg.from?.username ? `telegram:${msg.from.username}` : `telegram:${userId}`
          const resolved = this.hooks.onApprovalDecision?.(arg.toUpperCase(), command, actor) ?? false
          await this.sendMessage(
            chatId,
            resolved ? `Sentinel [${arg.toUpperCase()}] -> ${command}` : `No pending approval for [${arg.toUpperCase()}].`,
          )
          return
        }
        if (this.hooks.onCommand !== undefined) {
          const reply = await this.hooks.onCommand({ chatId, userId, isPrivate, command, arg })
          if (reply.length > 0) await this.sendMessage(chatId, reply)
          return
        }
      }
    }

    const media: TelegramMediaItem[] = []
    if (msg.voice !== undefined) {
      const b64 = await this.downloadFileBase64(msg.voice.file_id)
      if (b64 !== undefined) {
        media.push({ kind: 'audio', mimeType: msg.voice.mime_type ?? 'audio/ogg', dataBase64: b64 })
      }
    }
    if (msg.audio !== undefined) {
      const b64 = await this.downloadFileBase64(msg.audio.file_id)
      if (b64 !== undefined) {
        media.push({
          kind: 'audio',
          mimeType: msg.audio.mime_type ?? 'audio/mpeg',
          dataBase64: b64,
          ...(msg.audio.file_name === undefined ? {} : { filename: msg.audio.file_name }),
        })
      }
    }
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1]
      if (largest !== undefined) {
        const b64 = await this.downloadFileBase64(largest.file_id)
        if (b64 !== undefined) {
          media.push({ kind: 'image', mimeType: 'image/jpeg', dataBase64: b64 })
        }
      }
    }
    if (msg.document !== undefined) {
      const b64 = await this.downloadFileBase64(msg.document.file_id)
      if (b64 !== undefined) {
        media.push({
          kind: 'document',
          mimeType: msg.document.mime_type ?? 'application/octet-stream',
          dataBase64: b64,
          ...(msg.document.file_name === undefined ? {} : { filename: msg.document.file_name }),
        })
      }
    }

    const missing = [msg.voice, msg.audio, msg.photo?.at(-1), msg.document].filter(item => item !== undefined).length - media.length
    if (rawText.length === 0 && media.length === 0) {
      // Somebody joined, or a message was pinned. In a group that isn't for her.
      if (isPrivate) await this.sendMessage(chatId, CANT_READ)
      return
    }

    if (this.hooks.onMessage !== undefined) {
      const confirm = isPrivate ? this.receipt?.(userId) : undefined
      let placeholderId: number | undefined
      let lastEditAt = 0
      /** The half answer that is on its way. The whole one waits for it, or both would stay in the chat. */
      let sending: Promise<void> | undefined
      const showProgress = async (fullTextSoFar: string): Promise<void> => {
        if (placeholderId === undefined) {
          placeholderId = await this.sendMessageReturningId(chatId, fullTextSoFar)
          if (isPrivate && placeholderId !== undefined && placeholderId > 0) this.incoming?.noteHalf(this.source, key, placeholderId)
        } else if (placeholderId > 0) {
          await this.editMessageText(chatId, placeholderId, fullTextSoFar)
        }
      }
      const onProgressDelta = async (fullTextSoFar: string): Promise<void> => {
        const now = Date.now()
        if (sending !== undefined || now - lastEditAt < 900 || fullTextSoFar.trim().length === 0) return
        lastEditAt = now
        sending = showProgress(fullTextSoFar).catch(() => undefined).finally(() => { sending = undefined })
        await sending
      }
      let reply: string
      const heard = isPassedOn ? asPassedOn(rawText, media) : { text: rawText || (media.some(m => m.kind === 'audio') ? '[Voice note]' : '[Media attachment]'), media }
      try {
        reply = await this.hooks.onMessage({
          chatId,
          userId,
          isPrivate,
          text: `${heard.text}${missing > 0 ? `\n[${missing} of the files in this message couldn't be fetched.]` : ''}`,
          media: heard.media,
          key: `${this.source}:${key}`,
          onProgressDelta,
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        if (isPrivate && isShuttingDown(error)) {
          leave()
          await sending
          if (placeholderId !== undefined && placeholderId > 0) await this.takeBack(chatId, placeholderId)
          return
        }
        if (needsNoWord(error, isPrivate)) return
        await this.sendMessage(chatId, isPrivate ? `I couldn't finish this. ${reason.slice(0, 300)}` : 'I couldn\'t finish this. Please try again later.')
        return
      }
      await sending
      const [first, ...others] = splitMessage(reply, TELEGRAM_LIMIT)
      if (first === undefined) return
      const sent = placeholderId !== undefined && placeholderId > 0
        ? await this.sendFormatted('editMessageText', { chat_id: chatId, message_id: placeholderId }, first)
        : await this.sendFormatted('sendMessage', { chat_id: chatId }, first)
      if (!sent) return
      for (const piece of others) if (!await this.sendFormatted('sendMessage', { chat_id: chatId }, piece)) return
      confirm?.()
    }
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    while (this.running && !signal.aborted) {
      try {
        const res = await this.callApi(
          'getUpdates',
          { offset: this.offset, timeout: this.pollTimeoutSec, allowed_updates: ['message', 'callback_query'] },
          signal,
        )
        if (res.ok && Array.isArray(res.result)) {
          this.problem = ''
          this.backoff.reset()
          // Don't wait for the answer. Her question to the owner is answered by a later update.
          for (const raw of res.result) this.take(raw as TelegramUpdate)
        } else {
          // Telegram refuses at once, for example while a second copy of Nyx asks too. Don't ask again right away.
          this.problem = `Telegram said no: ${(res.description ?? 'without a reason').slice(0, 160)}`
          await this.rest(signal)
        }
      } catch {
        if (!this.running || signal.aborted) break
        this.problem = 'Your server can\'t reach Telegram right now. Nyx will retry automatically.'
        await this.rest(signal)
      }
    }
  }

  /** Wait before the next try, unless she is ended meanwhile. */
  private rest(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(done, this.backoff.next())
      function done(): void { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
      signal.addEventListener('abort', done)
    })
  }
}
