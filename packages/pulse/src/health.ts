/**
 * VPS resource health sampler evaluating CPU load, memory pressure, and disk utilization.
 * @module @nyx-os/pulse/health
 */

import { statfsSync } from 'node:fs'
import { cpus, freemem, hostname, loadavg, totalmem, uptime } from 'node:os'
import type { HealthThresholds, VpsHealthSnapshot } from './types.ts'

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10
}

/**
 * Sample local host CPU load, memory usage, and filesystem free space.
 * @param diskPath - directory or mount path passed to `statfsSync`.
 * @param thresholds - warning thresholds evaluated against sampled values.
 * @returns point-in-time {@link VpsHealthSnapshot}.
 */
export function sampleVpsHealth(diskPath: string, thresholds: HealthThresholds): VpsHealthSnapshot {
  const cpuCount = Math.max(1, cpus().length)
  const load1m = loadavg()[0] ?? 0
  const loadPerCore = roundOneDecimal(load1m / cpuCount)
  const memoryTotalBytes = totalmem()
  const memoryFreeBytes = freemem()
  const memoryUsedPercent = memoryTotalBytes > 0
    ? roundOneDecimal(((memoryTotalBytes - memoryFreeBytes) / memoryTotalBytes) * 100)
    : 0

  let diskUsedPercent: number | null = null
  let diskFreeBytes: number | null = null
  const warnings: string[] = []

  try {
    const stat = statfsSync(diskPath)
    const blockSize = stat.bsize
    const total = stat.blocks * blockSize
    const free = stat.bavail * blockSize
    diskFreeBytes = free
    if (total > 0) {
      diskUsedPercent = roundOneDecimal(((total - free) / total) * 100)
    }
  } catch (error) {
    warnings.push(`disk stat failed for "${diskPath}": ${error instanceof Error ? error.message : String(error)}`)
  }

  if (diskUsedPercent !== null && diskUsedPercent >= thresholds.diskWarnPercent) {
    warnings.push(`disk usage ${diskUsedPercent}% >= ${thresholds.diskWarnPercent}%`)
  }
  if (memoryUsedPercent >= thresholds.memWarnPercent) {
    warnings.push(`memory usage ${memoryUsedPercent}% >= ${thresholds.memWarnPercent}%`)
  }
  if (loadPerCore >= thresholds.loadPerCoreWarn) {
    warnings.push(`load per core ${loadPerCore} >= ${thresholds.loadPerCoreWarn}`)
  }

  return {
    hostname: hostname(),
    uptimeSeconds: Math.floor(uptime()),
    cpuCount,
    load1m: roundOneDecimal(load1m),
    loadPerCore,
    memoryUsedPercent,
    memoryFreeBytes,
    memoryTotalBytes,
    diskPath,
    diskUsedPercent,
    diskFreeBytes,
    status: warnings.length > 0 ? 'warning' : 'ok',
    warnings,
    sampledAt: Date.now(),
  }
}
