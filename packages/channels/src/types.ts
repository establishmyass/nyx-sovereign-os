/**
 * Pure type definitions for Sovereign omnichannel outbound delivery and inbound webhooks.
 * @module @nyx-os/channels/types
 */

/** Supported outbound delivery channels. */
export type OutboundChannelKind = 'discord' | 'slack' | 'email' | 'telegram' | 'whatsapp' | 'feishu' | 'qq' | 'sms'

/** Urgency label carried by inbound webhook events. */
export type InboundUrgency = 'low' | 'normal' | 'high' | 'critical'

/** Request payload for sending an outbound message via Discord, Slack, or Email. */
export interface ChannelSendInput {
  readonly channel: OutboundChannelKind
  readonly text: string
  readonly subject?: string
  readonly to?: string
  readonly targetId?: string
}

/** Delivery outcome returned by outbound senders. */
export interface ChannelSendResult {
  readonly channel: OutboundChannelKind
  readonly ok: boolean
  readonly status: number
  readonly error?: string
}

/** Configuration summary for one channel (never exposes secret values). */
export interface ChannelStatusItem {
  readonly channel: OutboundChannelKind
  readonly configured: boolean
  readonly mode: string
  /** Her own phone number, for SMS. */
  readonly number?: string
}

/** Persisted inbound webhook inbox entry. */
export interface InboundInboxRecord {
  readonly id: number
  readonly source: string
  readonly title: string
  readonly body: string
  readonly urgency: InboundUrgency
  readonly payloadJson: string
  readonly receivedAt: number
}
