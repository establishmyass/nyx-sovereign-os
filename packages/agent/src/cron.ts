/**
 * Zero-dependency timezone-aware 5-field Cron parser and next-run calculator
 * powered by `Intl.DateTimeFormat`. Supports wildcard, step, range, list, and numeric fields.
 * @module @nyx-os/agent/cron
 */

export interface ParsedCron {
  readonly minutes: Set<number>
  readonly hours: Set<number>
  readonly daysOfMonth: Set<number>
  readonly months: Set<number>
  readonly daysOfWeek: Set<number>
}

function parseField(raw: string, min: number, max: number): Set<number> {
  const out = new Set<number>()
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (!token) throw new Error(`Empty cron token in "${raw}".`)
    const [rangePart, stepPart] = token.split('/')
    const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1
    if (!Number.isFinite(step) || step <= 0) throw new Error(`Invalid cron step "${token}".`)
    let start = min
    let end = max
    if (rangePart !== undefined && rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [aRaw, bRaw] = rangePart.split('-')
        start = Number.parseInt(aRaw ?? '', 10)
        end = Number.parseInt(bRaw ?? '', 10)
      } else {
        start = Number.parseInt(rangePart, 10)
        end = stepPart !== undefined ? max : start
      }
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < min || end > max || start > end) {
      throw new Error(`Invalid cron range "${token}" for bounds [${min}, ${max}].`)
    }
    for (let v = start; v <= end; v += step) out.add(v)
  }
  return out
}

export function parseCronExpression(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have 5 fields (got ${fields.length}): "${expr}"`)
  }
  return {
    minutes: parseField(fields[0] ?? '*', 0, 59),
    hours: parseField(fields[1] ?? '*', 0, 23),
    daysOfMonth: parseField(fields[2] ?? '*', 1, 31),
    months: parseField(fields[3] ?? '*', 1, 12),
    daysOfWeek: parseField(fields[4] ?? '*', 0, 6),
  }
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

function getZonedParts(ms: number, formatter: Intl.DateTimeFormat): {
  month: number
  day: number
  weekday: number
  hour: number
  minute: number
} {
  const parts = formatter.formatToParts(new Date(ms))
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const hourRaw = Number.parseInt(map.hour ?? '0', 10)
  return {
    month: Number.parseInt(map.month ?? '1', 10),
    day: Number.parseInt(map.day ?? '1', 10),
    weekday: WEEKDAY_MAP[map.weekday ?? 'Sun'] ?? 0,
    hour: hourRaw === 24 ? 0 : hourRaw,
    minute: Number.parseInt(map.minute ?? '0', 10),
  }
}

/**
 * Compute the next epoch timestamp (ms) strictly after `afterMs` matching `cronExpr` in `timezone`.
 */
export function computeNextCronRunMs(
  cronExpr: string,
  timezone: string = 'UTC',
  afterMs: number = Date.now(),
): number {
  const cron = parseCronExpression(cronExpr)
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    })
  } catch {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    })
  }

  // Advance to the start of the next whole minute and scan up to 366 days ahead.
  let candidate = (Math.floor(afterMs / 60_000) + 1) * 60_000
  const maxMs = candidate + 366 * 86_400_000
  while (candidate <= maxMs) {
    const p = getZonedParts(candidate, formatter)
    if (!cron.months.has(p.month) || !cron.daysOfMonth.has(p.day) || !cron.daysOfWeek.has(p.weekday)) {
      candidate += 3_600_000 - (p.minute * 60_000)
      continue
    }
    if (!cron.hours.has(p.hour)) {
      candidate += (60 - p.minute) * 60_000
      continue
    }
    if (!cron.minutes.has(p.minute)) {
      candidate += 60_000
      continue
    }
    // When the clocks go back, one hour comes twice. A plan for half past one still runs once.
    if (cron.hours.size < 24) {
      const before = getZonedParts(candidate - 3_600_000, formatter)
      if (before.hour === p.hour && before.minute === p.minute) {
        candidate += 60_000
        continue
      }
    }
    return candidate
  }
  throw new Error(`No matching cron run found within 366 days for "${cronExpr}" (${timezone}).`)
}
