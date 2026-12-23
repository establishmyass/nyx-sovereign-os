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
    const pulse = await kernel.mount(new NyxPulseService({
      watchdogIntervalMs: 0,
      quietHours: { startHour: 0, endHour: 0, timeZone: 'UTC' },
    }))
    pulse.registerPushHook((msg) => { notices.push(msg.title) })
    const missions = await kernel.mount(new NyxMissionsService({ dbPath: ':memory:' }))
    expect(tools.list().length).toBe(10) // 2 pulse + 8 missions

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

  it('advances and auto-completes active missions via setStepExecutor and mission_autopilot_step', async () => {
    kernel = new NyxKernel()
    const tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)
    const missions = await kernel.mount(new NyxMissionsService({ dbPath: ':memory:' }))

    const executed: number[] = []
    missions.setStepExecutor(async ({ stepIndex, stepTitle }) => {
      executed.push(stepIndex)
      return { status: 'verified', evidence: `verified:${stepTitle}` }
    })

    const m = missions.createMission({
      title: 'Autonomous release',
      objective: 'Ship v2',
      priority: 5,
      steps: [
        { title: 'Run checks' },
        { title: 'Publish release' },
      ],
    })

    const r1 = await tools.invoke('mission_autopilot_step', { missionId: m.id }, { sessionId: 'ap', actor: 'daemon' })
    expect(r1.ok).toBe(true)
    expect(missions.getMission(m.id)?.status).toBe('active')

    const r2 = await missions.runAutopilotStep(m.id)
    expect(r2.outcome).toBe('completed')
    expect(missions.getMission(m.id)?.status).toBe('completed')
    expect(executed).toEqual([0, 1])
  })

  it('guards runAutopilotStep with re-entrancy mutex and injects Reflexion lessons', async () => {
    kernel = new NyxKernel()
    const missions = await kernel.mount(new NyxMissionsService({ dbPath: ':memory:' }))

    missions.recordReflection({
      triggerPattern: 'Deploy database migration',
      failureSummary: 'Locked table',
      rootCause: 'No backup',
      preventiveRule: 'Always snapshot SQLite before running schema migration.',
    })
    let seenLessons: readonly string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    missions.setStepExecutor(async ({ lessons }) => {
      seenLessons = lessons ?? []
      await gate
      return { status: 'verified', evidence: 'ok' }
    })

    const m = missions.createMission({
      title: 'Deploy database migration',
      objective: 'Upgrade schema',
      steps: [{ title: 'Run migration' }],
    })
    const first = missions.runAutopilotStep(m.id)
    const concurrent = await missions.runAutopilotStep(m.id)
    expect(concurrent.executed).toBe(false)
    expect(concurrent.outcome).toBe('autopilot_busy')
    release()
    const done = await first
    expect(done.outcome).toBe('completed')
    expect(seenLessons.some(l => l.includes('Always snapshot SQLite'))).toBe(true)
  })
})
