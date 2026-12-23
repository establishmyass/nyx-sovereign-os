/**
 * Timezone-aware quiet-hours window calculation for Do-Not-Disturb digest buffering.
 * @module @nyx-os/pulse/quiet-hours
 */

import type { PulseUrgency, QuietHoursWindow } from './types.ts'

/**
 * Resolve the current local hour (0-23) in an IANA timezone.
 * @param date - instant to evaluate.
 * @param timeZone - IANA timezone identifier.
 * @returns integer hour in `[0, 23]`.
 */
export function localHourInTimeZone(date: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    hourCycle: 'h23',
  })
  const parsed = Number.parseInt(formatter.format(date), 10)
  return Number.isNaN(parsed) ? date.getUTCHours() : parsed % 24
}

/**
 * Decide whether an instant falls inside a quiet-hours window.
 * Supports overnight ranges (e.g. `23 -> 8`) and same-day ranges (e.g. `13 -> 15`).
 * Equal start and end hours disable quiet hours.
 * @param window - configured quiet-hours window.
 * @param date - instant to evaluate.
 * @returns `true` while quiet hours are active.
 */
export function isWithinQuietHours(window: QuietHoursWindow, date: Date): boolean {
  if (window.startHour === window.endHour) return false
  const hour = localHourInTimeZone(date, window.timeZone)
  if (window.startHour < window.endHour) {
    return hour >= window.startHour && hour < window.endHour
  }
  return hour >= window.startHour || hour < window.endHour
}

/**
 * Determine whether an urgency level must bypass quiet hours immediately.
 * @param urgency - notification urgency tier.
 * @returns `true` for `high` and `critical`.
 */
export function bypassesQuietHours(urgency: PulseUrgency): boolean {
  return urgency === 'high' || urgency === 'critical'
}
