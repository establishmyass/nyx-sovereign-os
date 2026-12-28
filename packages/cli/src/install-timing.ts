/** Private, one-shot installation timing. No app route, provider, log, event data or telemetry endpoint. */
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SettingsStore, type Disposer, type NyxKernel } from '@nyx-os/kernel'

const pathOf = (homeDir: string): string => join(homeDir, '.install-timing.json')
const KEY = 'firstAppReply'
const START = /^([1-9]\d{12}):(\d{1,13})$/

/** Use boot time for the interval. Both processes must have observed compatible clocks. */
function elapsed(start: string): number | undefined {
  const match = START.exec(start)
  if (!match) return
  let uptime: string
  try { uptime = readFileSync('/proc/uptime', 'utf8') } catch { return }
  const up = /^(\d{1,10})\.(\d{2})\s/.exec(uptime)
  if (!up) return
  const ms = Number(up[1]) * 1000 + Number(up[2]) * 10 - Number(match[2])
  const wall = Date.now() - Number(match[1])
  if (ms >= 0 && wall >= 0 && Math.abs(ms - wall) <= 2000) return ms
}

/** Called only once the domain setup has independently established a fresh data volume. */
export function beginInstallTiming(homeDir: string, start: string): void {
  try {
    const path = pathOf(homeDir)
    if (existsSync(path) || elapsed(start) === undefined) return
    new SettingsStore(path).set(KEY, start)
  } catch { /* Missing clocks or a read-only filesystem must not block setup. */ }
}

/** Inspect without modifying the file, even if a previous write was damaged. */
function read(homeDir: string): unknown {
  try {
    const path = pathOf(homeDir)
    const info = lstatSync(path)
    if (info.isFile() && (info.mode & 0o077) === 0 && info.size <= 128) {
      return (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)[KEY]
    }
  } catch { /* Older installations have no record. */ }
  return undefined
}

/** Only the running server subscribes. A successful answer replaces both clock readings with one duration. */
export function watchInstallTiming(kernel: NyxKernel, homeDir: string): Disposer {
  const start = read(homeDir)
  if (typeof start !== 'string' || !START.test(start)) return () => {}
  const off = kernel.on('agent:private-app-reply', () => {
    off()
    try {
      if (read(homeDir) !== start) return
      // A null record retires an invalid measurement instead of timing a later answer.
      new SettingsStore(pathOf(homeDir)).set(KEY, elapsed(start) ?? null)
    } catch { /* Timing is optional. Never turn an answer into a failure. */ }
  })
  return off
}

export function installTimingLine(homeDir: string): string | undefined {
  const ms = read(homeDir)
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0) return
  return `Installation to first app reply: ${ms} ms (${ms <= 600_000 ? 'within' : 'over'} 10 minutes)`
}
