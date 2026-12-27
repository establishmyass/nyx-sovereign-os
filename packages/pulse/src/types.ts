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

/** Plugin configuration for {@link ProactivePulseService}. */
export interface ProactivePulseConfig {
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
