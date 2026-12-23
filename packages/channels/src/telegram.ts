/**
 * Native zero-dependency Node 24 Telegram Bot long-polling bridge with owner allowlist,
 * conversational agent hook, slash commands, Pulse push delivery, and inline Sentinel approvals.
 * @module @nyx-os/channels/telegram
 */

import type { ApprovalDecisionAction, PendingImApproval } from '@nyx-os/sentinel'

export interface TelegramUpdate {
  readonly update_id: number
  readonly message?: {
    readonly message_id: number
    readonly chat: { readonly id: number }
    readonly from?: { readonly id: number; readonly username?: string }
    readonly text?: string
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
    readonly text: string
  }) => Promise<string>
  readonly onCommand?: (ctx: {
    readonly chatId: string
    readonly userId: string
    readonly command: string
    readonly arg: string
  }) => Promise<string>
  readonly onApprovalDecision?: (code: string, action: ApprovalDecisionAction, actor: string) => boolean
}

export interface TelegramBridgeOptions {
  readonly token: string
  readonly allowedUserIds: readonly string[]
  readonly apiBaseUrl?: string
  readonly pollTimeoutSec?: number
  readonly fetchFn?: typeof fetch
  readonly hooks?: TelegramBridgeHooks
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
export class TelegramBotBridge {
  private readonly token: string
  private readonly allowedUsers: Set<string>
  private readonly apiBase: string
  private readonly pollTimeoutSec: number
  private readonly fetchImpl: typeof fetch
  private hooks: TelegramBridgeHooks
  private readonly knownChatIds = new Set<string>()
  private offset = 0
  private running = false
  private abortController: AbortController | undefined
  private loopPromise: Promise<void> | undefined

  constructor(options: TelegramBridgeOptions) {
    this.token = options.token.trim()
    this.allowedUsers = new Set(options.allowedUserIds.map(id => id.trim()).filter(Boolean))
    this.apiBase = (options.apiBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '')
    this.pollTimeoutSec = options.pollTimeoutSec ?? 25
    this.fetchImpl = options.fetchFn ?? fetch
    this.hooks = options.hooks ?? {}
    for (const id of this.allowedUsers) {
      if (/^-?\d+$/.test(id)) this.knownChatIds.add(id)
    }
  }

  setHooks(hooks: TelegramBridgeHooks): void {
    this.hooks = { ...this.hooks, ...hooks }
  }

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
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    })
    const data = await res.json() as { ok?: boolean; result?: unknown; description?: string }
    return {
      ok: res.ok && data.ok !== false,
      ...(data.result === undefined ? {} : { result: data.result }),
      ...(data.description === undefined ? {} : { description: data.description }),
    }
  }

  /** Send a text message to a specific Telegram chat. */
  async sendMessage(
    chatId: string,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<boolean> {
    const out = await this.callApi('sendMessage', {
      chat_id: chatId,
      text: text.slice(0, 4096),
      ...(replyMarkup === undefined ? {} : { reply_markup: replyMarkup }),
    })
    return out.ok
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
    const text = [
      `Sentinel approval required [${approval.code}]`,
      `Tool: ${approval.toolName}`,
      `Session: ${approval.sessionId}`,
      `Reason: ${approval.reason}`,
    ].join('\n')
    const markup = {
      inline_keyboard: [[
        { text: 'Approve', callback_data: `sentinel:approve:${approval.code}` },
        { text: 'Trust 30m', callback_data: `sentinel:trust:${approval.code}` },
        { text: 'Deny', callback_data: `sentinel:deny:${approval.code}` },
      ]],
    }
    return this.broadcast(text, markup)
  }

  /** Process one Telegram update (exposed directly for deterministic testing). */
  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.update_id >= this.offset) {
      this.offset = update.update_id + 1
    }

    if (update.callback_query !== undefined) {
      const cb = update.callback_query
      const userId = String(cb.from.id)
      if (!this.isAllowed(userId)) {
        await this.callApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Unauthorized' }).catch(() => {})
        return
      }
      const data = cb.data ?? ''
      const match = /^sentinel:(approve|trust|deny):([A-Z0-9]+)$/.exec(data)
      if (match !== null) {
        const action = match[1] as ApprovalDecisionAction
        const code = match[2] as string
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
      }
      return
    }

    const msg = update.message
    if (msg === undefined || typeof msg.text !== 'string') return
    const userId = msg.from !== undefined ? String(msg.from.id) : String(msg.chat.id)
    if (!this.isAllowed(userId)) return

    const chatId = String(msg.chat.id)
    this.knownChatIds.add(chatId)
    const text = msg.text.trim()
    if (text.length === 0) return

    const cmdMatch = /^\/([a-z_]+)(?:@[A-Za-z0-9_]+)?(?:\s+(.*))?$/is.exec(text)
    if (cmdMatch !== null) {
      const command = (cmdMatch[1] ?? '').toLowerCase()
      const arg = (cmdMatch[2] ?? '').trim()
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
        const reply = await this.hooks.onCommand({ chatId, userId, command, arg })
        if (reply.length > 0) await this.sendMessage(chatId, reply)
        return
      }
    }

    if (this.hooks.onMessage !== undefined) {
      const reply = await this.hooks.onMessage({ chatId, userId, text })
      if (reply.length > 0) await this.sendMessage(chatId, reply)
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
          for (const raw of res.result) {
            await this.handleUpdate(raw as TelegramUpdate)
          }
        }
      } catch {
        if (!this.running || signal.aborted) break
        await new Promise<void>(resolve => setTimeout(resolve, 2000))
      }
    }
  }
}
