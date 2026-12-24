import { afterEach, describe, expect, it } from 'vitest'
import { NyxKernel, SystemPromptRegistry, ToolRegistry } from '@nyx-os/kernel'
import { NyxForgeService } from '@nyx-os/forge'
import { NyxMemoryService } from '@nyx-os/memory'
import { NyxMeshService } from '@nyx-os/mesh'
import { NyxMissionsService } from '@nyx-os/missions'
import { NyxPulseService } from '@nyx-os/pulse'
import { NyxRouterService } from '@nyx-os/router'
import { NyxSentinelService } from '@nyx-os/sentinel'
import { NyxCortexService } from '../src/index.ts'

describe('@nyx-os/cortex', () => {
  let kernel: NyxKernel | undefined

  afterEach(async () => {
    if (kernel !== undefined) {
      await kernel.shutdown()
      kernel = undefined
    }
  })

  it('synthesizes sleep-time dream cycles and predictive-care anticipation across all services', async () => {
    kernel = new NyxKernel()
    const prompts = new SystemPromptRegistry()
    const tools = new ToolRegistry(kernel)
    kernel.provide('prompts', prompts)
    kernel.provide('tools', tools)

    const memory = await kernel.mount(new NyxMemoryService({ path: ':memory:' }))
    await kernel.mount(new NyxSentinelService({ auditDbPath: ':memory:' }))
    await kernel.mount(new NyxPulseService({ watchdogIntervalMs: 0 }))
    await kernel.mount(new NyxMeshService({ dbPath: ':memory:' }))
    await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
    const missions = await kernel.mount(new NyxMissionsService({ dbPath: ':memory:' }))
    await kernel.mount(new NyxForgeService({ dbPath: ':memory:' }))
    const cortex = await kernel.mount(new NyxCortexService({ dbPath: ':memory:' }))

    memory.addCommitment({ title: 'Renew domain', dueAt: Date.now() - 60_000 })
    const m = missions.createMission({ title: 'Sync vault', objective: 'Rotate keys', steps: [{ title: 'rotate' }] })
    await missions.escalateBlocker({ missionId: m.id, reason: 'Need 2FA' })

    const brief = cortex.anticipateNeeds()
    expect(brief.signals.some(s => s.category === 'commitment' && s.severity === 'urgent')).toBe(true)
    expect(brief.signals.some(s => s.category === 'mission' && s.severity === 'urgent')).toBe(true)

    const dream = await cortex.runDreamCycle({ trigger: 'manual' })
    expect(dream.overdueCommitments).toBe(1)
    expect(dream.blockedMissions).toBe(1)
    expect(cortex.listDreams(5)).toHaveLength(1)
    expect(cortex.cognitiveStatus().totalDreams).toBe(1)
    expect(prompts.assemble().runtimeContext).toContain('Cortex predictive care signals')

    cortex.setDreamSynthesizer(async ({ signals }) => `Proactive insight: address ${signals.length} signal(s) first thing tomorrow.`)
    expect((await cortex.runDreamCycle({ trigger: 'scheduled' })).synthesis).not.toContain('[LLM Reflection]')
    const dream2 = await cortex.runDreamCycle({ trigger: 'manual' })
    expect(dream2.synthesis).toContain('[LLM Reflection]')
    expect(dream2.synthesis).toContain('Proactive insight: address 2 signal(s)')

    const healRes = await tools.invoke('cortex_self_heal', {}, { sessionId: 'c1', actor: 'agent' })
    expect(healRes.ok).toBe(true)
    expect(healRes.output).toContain('"auditChainOk":true')
    const healDirect = await cortex.runSelfHeal()
    expect(healDirect.auditChainOk).toBe(true)
  })
})
