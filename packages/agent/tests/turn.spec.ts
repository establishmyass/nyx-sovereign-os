import { afterEach, describe, expect, it } from 'vitest'
import { NyxKernel, SystemPromptRegistry, ToolRegistry, defineTool } from '@nyx-os/kernel'
import { NyxLlmService, type LlmStreamEvent, type LlmStreamRequest } from '@nyx-os/llm'
import { NyxRouterService } from '@nyx-os/router'
import { NyxSentinelService } from '@nyx-os/sentinel'
import { NyxAgentService, type NyxAgentOptions } from '../src/index.ts'

const done = (stopReason = 'end_turn'): LlmStreamEvent => ({ type: 'done', stopReason, routeUsed: 'anthropic/test' })
const say = (text: string): LlmStreamEvent[] => [{ type: 'text-delta', delta: text }, done()]
let ids = 0
const call = (name: string, args: Record<string, unknown> = {}): LlmStreamEvent[] => [{ type: 'tool-call', call: { id: `c${ids += 1}`, name, arguments: args } }, done('tool_use')]

describe('one turn', () => {
  let kernel: NyxKernel | undefined
  afterEach(async () => { await kernel?.shutdown(); kernel = undefined })

  async function boot(answer: (request: LlmStreamRequest, index: number) => readonly LlmStreamEvent[] | Promise<readonly LlmStreamEvent[]>, options: NyxAgentOptions = {}) {
    kernel = new NyxKernel()
    const tools = new ToolRegistry(kernel)
    kernel.provide('prompts', new SystemPromptRegistry())
    kernel.provide('tools', tools)
    const llm = await kernel.mount(new NyxLlmService())
    const sentinel = await kernel.mount(new NyxSentinelService({ auditDbPath: ':memory:' }))
    await kernel.mount(new NyxRouterService({ dbPath: ':memory:' }))
    const agent = await kernel.mount(new NyxAgentService({ dbPath: ':memory:', schedulerIntervalMs: 0, registerTools: false, ...options }))
    const requests: LlmStreamRequest[] = []
    llm.setDriver('anthropic', async function* (_endpoint, request) { yield* await answer(request, requests.push(request) - 1) })
    return { agent, requests, sentinel, tools }
  }

  it('gives her a last step to say where it stands, and never ends without a word', async () => {
    let looks = 0
    const { agent, requests, tools } = await boot(() => call('look', { at: looks }))
    tools.register(defineTool({ name: 'look', description: '', parameters: {}, execute: () => { looks += 1; return looks } }))
    const { steps, text } = await agent.chat({ message: 'Look around', maxSteps: 3 })
    expect({ steps, looks }).toEqual({ steps: 3, looks: 2 })
    expect(requests.map(request => /used all your steps/.test(request.systemPrompt ?? ''))).toEqual([false, false, true])
    expect(text).toMatch(/Say "go on"/)
    // The conversation ends with an answer, so the next message fits after it.
    expect(agent.listMessages(agent.listSessions()[0]!.id).at(-1)).toMatchObject({ role: 'assistant', toolCalls: [] })
  })

  it('comes to an end when the time for one answer is over, but not while the owner thinks', async () => {
    const { agent, requests, sentinel, tools } = await boot((request, index) => /as long as one answer may take/.test(request.systemPrompt ?? '') ? say('This is how far I got.') : call(index === 0 ? 'ask' : 'work'), { maxWorkMs: 150 })
    tools.register(defineTool({ name: 'ask', description: '', parameters: {}, execute: async (_args, { sessionId, runId, signal }) => sentinel.askOwner({ sessionId, toolName: 'ask', reason: 'May I?', detail: '', waitMs: 5000, ...(runId === undefined ? {} : { runId }) }, signal) }))
    let worked = 0
    tools.register(defineTool({ name: 'work', description: '', parameters: {}, execute: async () => { worked += 1; await new Promise(end => setTimeout(end, 60)); return worked } }))
    const answer = agent.chat({ message: 'Work' })
    await new Promise(end => setTimeout(end, 400))
    const [question] = sentinel.pendingApprovals()
    sentinel.decidePending(question?.code ?? '', 'approve')
    expect((await answer).text).toBe('This is how far I got.')
    // The owner took longer than the whole time, and she still got to work.
    expect(worked).toBeGreaterThanOrEqual(2)
    expect(requests.length).toBeLessThan(8)
  })

  it('takes nothing from an answer that was stopped, and asks again with the same request', async () => {
    const { agent, requests } = await boot((_request, index) => index === 0
      ? [...Array.from({ length: 200 }, (): LlmStreamEvent => ({ type: 'thinking-delta', delta: 'Let me think about that once more from the start. ' })), ...say('Never read.')]
      : say('Four.'))
    const result = await agent.chat({ message: 'Two and two?' })
    expect(result).toMatchObject({ text: 'Four.', steps: 1, thinking: '' })
    expect(requests[1]?.messages).toEqual(requests[0]?.messages)
  })

  it('asks a second model when the first breaks off in the middle of a call', async () => {
    const { agent, requests } = await boot((_request, index) => {
      if (index > 0) return say('From the other one.')
      return [{ type: 'tool-input-delta', id: 'c', name: 'look', delta: '{"a":' }, { type: 'tool-input-delta', id: 'c', name: 'look', delta: 'BREAK' }]
    })
    const llm = kernel!.require<NyxLlmService>('llm')
    llm.setDriver('anthropic', async function* (_endpoint, request) {
      if (requests.push(request) === 1) {
        yield { type: 'tool-input-delta', id: 'c', name: 'look', delta: '{"a":' }
        throw new Error('The line is dead.')
      }
      yield* say('From the other one.')
    })
    const router = kernel!.require<NyxRouterService>('router')
    router.setRoleRoute('coordinator', { primaryRoute: 'anthropic/one', fallbackRoute: 'anthropic/two' })
    expect((await agent.chat({ message: 'Go' })).text).toBe('From the other one.')
    expect(requests.map(request => request.route)).toEqual(['anthropic/one', 'anthropic/two'])
  })
})
