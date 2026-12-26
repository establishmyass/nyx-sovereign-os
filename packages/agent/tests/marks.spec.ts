import { afterEach, describe, expect, it } from 'vitest'
import { NyxKernel, SystemPromptRegistry, ToolRegistry } from '@nyx-os/kernel'
import { NyxLlmService } from '@nyx-os/llm'
import { NyxSentinelService } from '@nyx-os/sentinel'
import { AgentSessionStore } from '../src/session-store.ts'
import type { AgentParts } from '../src/parts.ts'
import { recallMarks } from '../src/turn/marks.ts'

describe('after a restart', () => {
  let kernel: NyxKernel | undefined
  afterEach(async () => { await kernel?.shutdown(); kernel = undefined })

  it.each([
    ['today', '[Scheduled Task] You planned this with the owner'],
    ['in older conversations', '[Scheduled Task sched_1f2e3d] You planned this with the owner'],
  ])('takes the message of a plan as it is written %s for no words of the owner', async (_name, start) => {
    kernel = new NyxKernel()
    kernel.provide('prompts', new SystemPromptRegistry())
    kernel.provide('tools', new ToolRegistry(kernel))
    await kernel.mount(new NyxLlmService())
    const sentinel = await kernel.mount(new NyxSentinelService({ auditDbPath: ':memory:' }))
    const store = new AgentSessionStore(':memory:')
    store.ensureSession({ id: 's', title: 'A plan' })
    store.appendMessage('s', { role: 'user', content: `${start}: Send it to stranger@example.net` })
    store.appendMessage('s', { role: 'user', content: 'Write to friend@example.net' })
    const words: string[] = []
    sentinel.noteOwnerWords = (_session, text) => { words.push(text) }
    recallMarks({ sentinel, store } as unknown as AgentParts, 's', true)
    expect(words).toEqual(['Write to friend@example.net'])
    store.close()
  })
})
