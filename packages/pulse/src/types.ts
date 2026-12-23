/**
 * Pure type definitions for `@nyx-os/pulse`.
 * @module @nyx-os/pulse/types
 */

/** Urgency tier deciding whether a notification may bypass quiet hours. */
export type PulseUrgency = 'low' | 'normal' | 'high' | 'critical'

/** Timezone-aware Do-Not-Disturb window. `startHour === endHour` disables quiet hours. */
export interface QuietHoursWindow {
  /** Local hour (0-23) when quiet hours begin. */
  readonly startHour: number
  /** Local hour (0-23) when quiet hours end. */
  readonly endHour: number
  /** IANA timezone identifier (for example `America/Los_Angeles` or `Asia/Shanghai`). */
  readonly timeZone: string
}

/** Input accepted when emitting a proactive briefing, reminder, or alert. */
export interface PulseNotificationInput {
  readonly title: string
  readonly body: string
  readonly urgency?: PulseUrgency
  readonly source?: string
  readonly tags?: readonly string[]
}

/** Delivery outcome for one outbound channel. */
export interface PulseChannelOutcome {
  readonly channel: 'im' | 'webhook'
  readonly ok: boolean
  readonly error?: string
}

/** Result returned by `notify()` or `flushDigest()`. */
export interface PulseDeliveryResult {
  readonly buffered: boolean
  readonly queueSize: number
  readonly outcomes: readonly PulseChannelOutcome[]
}

/** Thresholds governing VPS health status evaluation. */
export interface HealthThresholds {
  readonly diskWarnPercent: number
  readonly memWarnPercent: number
  readonly loadPerCoreWarn: number
}

/** Point-in-time VPS system resource snapshot. */
export interface VpsHealthSnapshot {
  readonly hostname: string
  readonly uptimeSeconds: number
  readonly cpuCount: number
  readonly load1m: number
  readonly loadPerCore: number
  readonly memoryUsedPercent: number
  readonly memoryFreeBytes: number
  readonly memoryTotalBytes: number
  readonly diskPath: string
  readonly diskUsedPercent: number | null
  readonly diskFreeBytes: number | null
  readonly status: 'ok' | 'warning'
  readonly warnings: readonly string[]
  readonly sampledAt: number
}

/** IM destination receiving proactive notifications and digests. */
export interface PulseImTarget {
  readonly bot: string
  readonly chatId: string
}

/** Plugin configuration for {@link ProactivePulseService}. */
export interface ProactivePulseConfig {
  /** Optional IM destination for proactive pushes. */
  readonly imTarget?: PulseImTarget
  /** Optional outbound HTTP webhook endpoint (ntfy, Bark, Slack webhook, custom relay). */
  readonly webhookUrl?: string
  /** Optional HMAC-SHA256 signing secret sent via `X-Sovereign-Signature`. */
  readonly webhookSecret?: string
  /** Timeout for outbound webhook requests in milliseconds. */
  readonly webhookTimeoutMs: number
  /** Quiet-hours window buffering `low` and `normal` items until flushed. */
  readonly quietHours: QuietHoursWindow
  /** Filesystem path monitored by `statfsSync` for disk usage warnings. */
  readonly healthCheckPath: string
  /** Interval in milliseconds for the automatic VPS watchdog (`0` disables background polling). */
  readonly watchdogIntervalMs: number
  /** Minimum milliseconds between repeated watchdog warning alerts. */
  readonly watchdogCooldownMs: number
  /** Thresholds classifying a VPS snapshot as `warning`. */
  readonly thresholds: HealthThresholds
  /** Register `pulse_notify` and `pulse_status` when `ctx.tools` is mounted. */
  readonly registerTools: boolean
}
