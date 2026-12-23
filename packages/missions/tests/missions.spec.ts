import { afterEach, describe, expect, it } from 'vitest'
import { NyxKernel, SystemPromptRegistry, ToolRegistry } from '@nyx-os/kernel'
import { NyxPulseService } from '@nyx-os/pulse'
import { NyxMissionsService } from '../src/index.ts'

describe('@nyx-os/missions', () => {
  let kernel: NyxKernel | undefined

  afterEach(async () => {
    if (kernel !== undefined) {
      await kernel.shutdown()
      kernel = undefined
    }
  })

  it('tracks multi-stage missions, Reflexion rules, context injection, and Pulse escalations', async () => {
    kernel = new NyxKernel()
    const prompts = new SystemPromptRegistry()
    const tools = new ToolRegistry(kernel)
    kernel.provide('prompts', prompts)
    kernel.provide('tools', tools)

    const notices: string[] = []
    const pulse = await kernel.mount(new NyxPulseService({ watchdogIntervalMs: 0 }))
    pulse.registerPushHook((msg) => { notices.push(msg.title) })
    const missions = await kernel.mount(new NyxMissionsService({ dbPath: ':memory:' }))
    expect(tools.list().length).toBe(9) // 2 pulse + 7 missions

    const m = missions.createMission({
      title: 'Deploy TLS edge',
      objective: 'Ship HTTPS reverse proxy cleanly',
      priority: 5,
      steps: [
        { title: 'Configure Caddyfile', verification: 'caddy validate' },
        { title: 'Smoke test /api/health', verification: 'HTTP 200' },
      ],
    })
    missions.updateStep({ missionId: m.id, stepIndex: 0, status: 'verified', evidence: 'ok' })
    missions.recordReflection({
      missionId: m.id,
      triggerPattern: 'Caddy HTTPS proxy TLS',
      failureSummary: 'Port 443 blocked',
      rootCause: 'Firewall rule missing',
      preventiveRule: 'Open TCP 443 before starting Caddy TLS edge.',
    })
    const ctx = prompts.assemble().runtimeContext
    expect(ctx).toContain('Deploy TLS edge')
    expect(missions.recallReflections('Caddy TLS', 3).length).toBeGreaterThan(0)

    await missions.escalateBlocker({ missionId: m.id, reason: 'Waiting for DNS A record' })
    expect(notices.some(t => t.includes('Mission blocked'))).toBe(true)

    missions.updateStep({ missionId: m.id, stepIndex: 1, status: 'verified', evidence: '200 OK' })
    await missions.completeMission({ missionId: m.id, summary: 'All green!' })
    expect(notices.some(t => t.includes('Mission completed'))).toBe(true)
  })
})
