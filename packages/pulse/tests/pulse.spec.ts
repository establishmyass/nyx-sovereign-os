import { afterEach, describe, expect, it } from 'vitest'
import { NyxKernel, ToolRegistry } from '@nyx-os/kernel'
import { NyxPulseService } from '../src/index.ts'

describe('@nyx-os/pulse', () => {
  let kernel: NyxKernel | undefined

  afterEach(async () => {
    if (kernel !== undefined) {
      await kernel.shutdown()
      kernel = undefined
    }
  })

  it('buffers low-urgency alerts in quiet hours, bypasses for critical, and flushes digest', async () => {
    kernel = new NyxKernel()
    const tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)

    const delivered: string[] = []
    const pulse = await kernel.mount(new NyxPulseService({
      quietHours: { startHour: 22, endHour: 8, timeZone: 'UTC' },
      watchdogIntervalMs: 0,
    }))
    pulse.registerPushHook((msg) => { delivered.push(msg.title) })
    expect(tools.list().length).toBe(2)

    const quietTime = new Date('2026-12-23T23:30:00Z')
    const deferred = await pulse.notify({ title: 'Low note', body: 'zzz', urgency: 'low', now: quietTime })
    expect(deferred.deferredToDigest).toBe(true)
    expect(pulse.pendingDigestCount()).toBe(1)

    const critical = await pulse.notify({ title: 'Server down', body: 'boom', urgency: 'critical', now: quietTime })
    expect(critical.delivered).toBe(true)
    expect(delivered).toContain('Server down')

    const flushed = await pulse.flushDigest()
    expect(flushed.count).toBe(1)
    expect(pulse.pendingDigestCount()).toBe(0)
    expect(pulse.health().cpuCount).toBeGreaterThan(0)
  })
})
