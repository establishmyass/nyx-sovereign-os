/**
 * @nyx-os/pulse — Proactive Pulse notifications, quiet-hours digest buffering,
 * HMAC-SHA256 outbound webhooks, and VPS resource watchdog.
 * @module @nyx-os/pulse
 */

import { createHmac } from 'node:crypto'
import { BaseNyxService, NyxError, defineTool, type Disposer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import { sampleVpsHealth } from './health.ts'
import { bypassesQuietHours, isWithinQuietHours } from './quiet-hours.ts'
import type {
  HealthThresholds,
  ProactivePulseConfig,
  PulseUrgency,
  QuietHoursWindow,
  VpsHealthSnapshot,
} from './types.ts'

export type * from './types.ts'
export { sampleVpsHealth } from './health.ts'
export { bypassesQuietHours, isWithinQuietHours, localHourInTimeZone } from './quiet-hours.ts'

export interface PulseMessage {
  readonly title: string
  readonly body: string
  readonly urgency: PulseUrgency
  readonly source: string
  readonly tags?: readonly string[]
  readonly createdAt: number
}

export interface PulseDispatchResult {
  readonly delivered: boolean
  readonly deferredToDigest: boolean
  readonly channels: readonly string[]
}

export type PulseChannelPushHook = (message: PulseMessage) => Promise<void> | void

export interface NyxPulseOptions {
  readonly webhookUrl?: string
  readonly webhookSecret?: string
  readonly webhookTimeoutMs?: number
  readonly quietHours?: QuietHoursWindow
  readonly healthCheckPath?: string
  readonly watchdogIntervalMs?: number
  readonly watchdogCooldownMs?: number
  readonly thresholds?: HealthThresholds
  readonly registerTools?: boolean
}

const URGENCIES = new Set<PulseUrgency>(['low', 'normal', 'high', 'critical'])

export class NyxPulseService extends BaseNyxService {
  private cfg: ProactivePulseConfig
  private readonly digestBuffer: PulseMessage[] = []
  private readonly recentHistory: PulseMessage[] = []
  private readonly lastWatchdogAlerts = new Map<string, number>()
  private readonly pushHooks = new Set<PulseChannelPushHook>()
  private readonly disposers: Disposer[] = []
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(options: NyxPulseOptions = {}) {
    super('pulse')
    this.cfg = {
      ...(options.webhookUrl === undefined ? {} : { webhookUrl: options.webhookUrl }),
      ...(options.webhookSecret === undefined ? {} : { webhookSecret: options.webhookSecret }),
      webhookTimeoutMs: options.webhookTimeoutMs ?? 10_000,
      quietHours: options.quietHours ?? { startHour: 23, endHour: 8, timeZone: process.env.TZ || 'UTC' },
      healthCheckPath: options.healthCheckPath ?? '/',
      watchdogIntervalMs: options.watchdogIntervalMs ?? 300_000,
      watchdogCooldownMs: options.watchdogCooldownMs ?? 1_800_000,
      thresholds: options.thresholds ?? { diskWarnPercent: 85, memWarnPercent: 90, loadPerCoreWarn: 2.0 },
      registerTools: options.registerTools ?? true,
    }
  }

  registerPushHook(hook: PulseChannelPushHook): Disposer {
    this.pushHooks.add(hook)
    return () => { this.pushHooks.delete(hook) }
  }

  get quietHours(): QuietHoursWindow {
    return this.cfg.quietHours
  }

  /** Change the hours in which only urgent alerts come through. Equal hours turn them off. */
  setQuietHours(quietHours: QuietHoursWindow): void {
    const { startHour, endHour, timeZone } = quietHours
    if (![startHour, endHour].every(hour => Number.isInteger(hour) && hour >= 0 && hour <= 23)) {
      throw new NyxError('Quiet hours need whole hours from 0 to 23.', 'PULSE_QUIET_HOURS')
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone })
    } catch {
      throw new NyxError(`Unknown time zone "${timeZone}".`, 'PULSE_QUIET_HOURS')
    }
    this.cfg = { ...this.cfg, quietHours: { startHour, endHour, timeZone } }
  }

  recentPulses(limit: number = 20): PulseMessage[] {
    const cap = Math.max(1, Math.min(50, Math.floor(limit)))
    return this.recentHistory.slice(-cap).reverse()
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    const waiting = kernel.get<SettingsStore>('settings')?.get('waitingAlerts')
    if (Array.isArray(waiting)) this.digestBuffer.push(...waiting.filter((item: Partial<PulseMessage> | null): item is PulseMessage => typeof item?.title === 'string' && typeof item.body === 'string'))
    if (this.cfg.registerTools) {
      const tools = kernel.get<import('@nyx-os/kernel').ToolRegistry>('tools')
      if (tools !== undefined) {
        this.disposers.push(
          tools.register(defineTool({
            name: 'pulse_notify',
            description: 'Alert the owner on the devices where they allowed alerts, and in Telegram when it is connected. Only for something that they would want to know now, because your answer in this chat reaches them anyway. In their quiet hours `low` and `normal` wait until these are over.',
            parameters: {
              title: { type: 'string', required: true, description: 'A few words.' },
              body: { type: 'string', required: true },
              urgency: { type: 'string', enum: ['low', 'normal', 'high', 'critical'], description: 'normal without it. high and critical also come in the quiet hours.' },
              source: { type: 'string', description: 'Leave it out.' },
            },
            execute: async args => this.notify({
              title: String(args.title ?? ''),
              body: String(args.body ?? ''),
              urgency: URGENCIES.has(args.urgency as PulseUrgency) ? args.urgency as PulseUrgency : 'normal',
              source: typeof args.source === 'string' && args.source.trim().length > 0 ? args.source : 'agent',
            }),
          })),
          tools.register(defineTool({
            name: 'pulse_status',
            description: 'See how busy the computer is that you run on (processor, memory, disk), the owner\'s quiet hours and the latest alerts. Updates, services and logs of a server belong to server care.',
            parameters: {},
            execute: () => ({
              health: this.health(),
              bufferedCount: this.pendingDigestCount(),
              quietHours: this.cfg.quietHours,
              recent: this.recentPulses(10),
            }),
          })),
        )
      }
    }

    if (this.cfg.watchdogIntervalMs > 0) {
      this.timer = setInterval(() => {
        void this.tickWatchdog()
      }, this.cfg.watchdogIntervalMs)
      this.timer.unref?.()
    }
  }

  override stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    while (this.disposers.length > 0) {
      this.disposers.pop()?.()
    }
    super.stop()
  }

  health(): VpsHealthSnapshot {
    return sampleVpsHealth(this.cfg.healthCheckPath, this.cfg.thresholds)
  }

  pendingDigestCount(): number {
    return this.digestBuffer.length
  }

  async notify(input: {
    readonly title: string
    readonly body: string
    readonly urgency?: PulseUrgency
    readonly source?: string
    readonly tags?: readonly string[]
    readonly now?: Date
  }): Promise<PulseDispatchResult> {
    const urgency: PulseUrgency = input.urgency ?? 'normal'
    const nowDate = input.now ?? new Date()
    const message: PulseMessage = {
      title: input.title,
      body: input.body,
      urgency,
      source: input.source ?? 'nyx',
      ...(input.tags === undefined ? {} : { tags: input.tags }),
      createdAt: nowDate.getTime(),
    }

    if (isWithinQuietHours(this.cfg.quietHours, nowDate) && !bypassesQuietHours(urgency)) {
      this.digestBuffer.push(message)
      this.saveDigest()
      return { delivered: false, deferredToDigest: true, channels: ['digest'] }
    }
    return this.deliverNow(message)
  }

  /** Kept on disk, because the server may restart during the night. */
  private saveDigest(): void {
    this.kernelRef?.get<SettingsStore>('settings')?.set('waitingAlerts', this.digestBuffer.slice(-100))
  }

  async flushDigest(): Promise<{ count: number; delivered: boolean }> {
    if (this.digestBuffer.length === 0) return { count: 0, delivered: false }
    const items = this.digestBuffer.splice(0)
    this.saveDigest()
    const body = items.map(item => `• ${item.title}: ${item.body}`).join('\n')
    const res = await this.deliverNow({
      title: items.length === 1 ? 'While it was quiet' : `While it was quiet: ${items.length} things`,
      body,
      urgency: 'normal',
      source: 'pulse-digest',
      createdAt: Date.now(),
    })
    return { count: items.length, delivered: res.delivered }
  }

  private async deliverNow(message: PulseMessage): Promise<PulseDispatchResult> {
    this.recentHistory.push(message)
    if (this.recentHistory.length > 50) {
      this.recentHistory.splice(0, this.recentHistory.length - 50)
    }
    const channels: string[] = []
    this.kernelRef?.emit('pulse:notify', message)
    for (const hook of this.pushHooks) {
      try {
        await hook(message)
        channels.push('hook')
      } catch {
        // Channel failure does not abort remaining delivery paths.
      }
    }
    if (this.cfg.webhookUrl !== undefined && this.cfg.webhookUrl.trim().length > 0) {
      try {
        const bodyStr = JSON.stringify(message)
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (this.cfg.webhookSecret !== undefined && this.cfg.webhookSecret.length > 0) {
          const sig = createHmac('sha256', this.cfg.webhookSecret).update(bodyStr).digest('hex')
          headers['x-nyx-signature'] = `sha256=${sig}`
          headers['x-sovereign-signature'] = `sha256=${sig}`
        }
        const ctrl = new AbortController()
        const t = setTimeout(() => ctrl.abort(), this.cfg.webhookTimeoutMs)
        try {
          const res = await fetch(this.cfg.webhookUrl, { method: 'POST', headers, body: bodyStr, signal: ctrl.signal })
          if (res.ok) channels.push('webhook')
        } finally {
          clearTimeout(t)
        }
      } catch {
        // Webhook failure is soft-isolated.
      }
    }
    return { delivered: true, deferredToDigest: false, channels }
  }

  async tickWatchdog(nowDate: Date = new Date()): Promise<void> {
    if (this.digestBuffer.length > 0 && !isWithinQuietHours(this.cfg.quietHours, nowDate)) {
      await this.flushDigest()
    }
    const snap = this.health()
    if (snap.warnings.length === 0) return
    const key = snap.warnings.join('|')
    const now = nowDate.getTime()
    const last = this.lastWatchdogAlerts.get(key) ?? 0
    if (now - last < this.cfg.watchdogCooldownMs) return
    this.lastWatchdogAlerts.set(key, now)
    await this.notify({
      title: 'VPS Health Warning',
      body: snap.warnings.join('\n'),
      urgency: 'high',
      source: 'pulse-watchdog',
      tags: ['vps', 'health'],
      now: nowDate,
    })
  }
}
