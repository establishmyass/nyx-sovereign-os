/**
 * Who may talk to Nyx through a chat app. Every list holds the owner's own accounts, and an empty list
 * lets nobody in.
 * @module @nyx-os/channels/access
 */

export type InboundChatChannel = 'telegram' | 'discord' | 'slack' | 'whatsapp' | 'feishu' | 'qq' | 'sms'

export interface ChannelAccessStatus {
  readonly channel: InboundChatChannel
  /** The app is set up to receive messages. */
  readonly connected: boolean
  /** How many of the owner's accounts are on the list. */
  readonly allowedCount: number
  readonly accounts: readonly string[]
  /** Other people that she may write to, where that costs money. */
  readonly people?: readonly string[]
  /** The setting that holds the list. */
  readonly setting: string
  /** Something came in since it was connected, so that way works too. */
  readonly hasHeard: boolean
  /** Receipt for the last authorized direct exchange. A reply means provider acceptance, not delivery. */
  readonly lastExchange?: { readonly account: string, readonly receivedAt: number, readonly repliedAt?: number }
  /** Why it doesn't work right now, for the owner. */
  readonly problem?: string
}

/** An account that wrote and got no answer. Kept in memory only, without what it wrote. */
export interface BlockedSender {
  readonly channel: InboundChatChannel
  readonly senderId: string
  readonly senderName?: string
  readonly at: number
}

/** Parse a comma-separated list of account ids. */
export function parseAllowlist(raw: string | undefined): Set<string> {
  return new Set((raw ?? '').split(',').map(part => part.trim()).filter(Boolean))
}

const MAX_BLOCKED = 20

/** The last accounts that were turned away, newest first, so the owner can find an id to add. */
export class BlockedSenderLog {
  private readonly entries = new Map<string, BlockedSender>()

  note(channel: InboundChatChannel, senderId: string, senderName?: string): void {
    const key = `${channel}:${senderId}`
    this.entries.delete(key)
    this.entries.set(key, {
      channel,
      senderId: senderId.slice(0, 80),
      ...(senderName === undefined ? {} : { senderName: senderName.slice(0, 80) }),
      at: Date.now(),
    })
    while (this.entries.size > MAX_BLOCKED) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  forget(channel: InboundChatChannel, senderId: string): void { this.entries.delete(`${channel}:${senderId}`) }

  list(): BlockedSender[] {
    return [...this.entries.values()].reverse()
  }
}
