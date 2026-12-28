import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxKernel, SystemPromptRegistry, ToolRegistry, defineTool } from '@nyx-os/kernel'
import { NyxLlmService, type LlmStreamRequest } from '@nyx-os/llm'
import { NyxMemoryService } from '../../memory/src/index.ts'
import { NyxAgentService } from '../src/service.ts'

const mark = 'FREIGHT-MARK'
const task = 'Review parcel manifest'
const source = 'app-failure'
const sessionId = 'app-check'
const actor = 'web-app:owner'

describe('one-turn learning evidence', () => {
  let folder: string
  let kernel: NyxKernel
  let tools: ToolRegistry
  let agent: NyxAgentService
  let memory: NyxMemoryService
  let requests: LlmStreamRequest[]
  let id: string
  let mode: 'normal' | 'step' | 'fail' | 'cancel' | 'error' | 'short' | 'discard'

  const decide = (action: 'try' | 'keep' | 'discard') => memory.learned.review(id, memory.learned.revision(id), action, task, 'Study birds')
  const ask = (message = task) => agent.chat({ actor, sessionId, message })
  const state = () => memory.learned.get(id)
  const boot = async () => {
    kernel = new NyxKernel()
    tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)
    kernel.provide('prompts', new SystemPromptRegistry())
    const llm = await kernel.mount(new NyxLlmService())
    memory = await kernel.mount(new NyxMemoryService({ path: join(folder, 'memory.sqlite') }))
    requests = []
    mode = 'normal'
    tools.register(defineTool({ name: 'inspect_parcel', description: 'Inspect.', parameters: {}, execute() {
      if (mode === 'error') throw new Error('The manifest is incomplete.')
      return 'Parcel checked.'
    } }))
    llm.setDriver('deepseek', async function* (_endpoint, req) {
      requests.push(req)
      if (mode === 'fail') throw new Error('Interrupted fixture.')
      if (mode === 'discard') decide('discard')
      if (mode === 'cancel') {
        agent.abortSession(sessionId)
        req.signal?.throwIfAborted()
      }
      if ((mode === 'step' || mode === 'error') && requests.length === 1) {
        yield { type: 'tool-call', call: { id: 'inspect', name: 'inspect_parcel', arguments: {} } }
        yield { type: 'done', stopReason: 'tool_use', routeUsed: req.route }
        return
      }
      yield { type: 'text-delta', delta: req.systemPrompt?.includes(mark) ? mark : 'None.' }
      yield { type: 'done', stopReason: mode === 'short' ? 'length' : 'end_turn', routeUsed: req.route }
    })
    agent = await kernel.mount(new NyxAgentService({ workspaceRoot: folder, dbPath: join(folder, 'agent.sqlite'), schedulerIntervalMs: 0, toolLoadingMode: 'all' }))
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-trial-receipt-'))
    await boot()
    agent.openChat(source, 'Fictional shipping error')
    id = memory.learned.propose({ from: 'mistake', quote: 'Missing mass', rule: 'Print ' + mark, fits: 'parcel manifest', sessionId: source }).id
    decide('try')
  })
  afterEach(async () => { await kernel.shutdown(); rmSync(folder, { recursive: true, force: true }) })

  it('preserves an owner-visible answer through restart without reinjecting it into the same conversation or search', async () => {
    mode = 'step'
    expect((await ask()).text).toBe(mark)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1]?.messages)).toContain('Parcel checked.')
    const answer = agent.listMessages(sessionId).at(-1)!
    expect(state()).toMatchObject({ trial: 'review', trialMessageId: answer.id, trialChat: sessionId, sessionId: source, uses: 1 })
    await kernel.shutdown()
    await boot()
    expect(state()?.trial).toBe('review')
    expect(agent.listMessages(sessionId).at(-1)?.content).toBe(mark)
    expect((await ask()).text).toBe('None.')
    expect(JSON.stringify(requests.at(-1))).not.toContain(mark)
    const result = await tools.invoke('session_recall', { number: answer.id }, { actor, sessionId })
    expect(result.output).not.toContain(mark)
    decide('keep')
    expect(state()?.trialChat).toBeUndefined()
    expect(memory.learned.fitting(task).map(item => item.id)).toEqual([id])
    memory.learned.switch(id, false, { by: 'owner' })
    await ask()
    expect(JSON.stringify(requests.at(-1))).not.toContain(mark)
  })

  it.each(['fail', 'cancel', 'error', 'short'] as const)('requires an explicit new trial after %s', async failure => {
    mode = failure
    if (failure === 'fail' || failure === 'cancel') await expect(ask()).rejects.toThrow()
    else await ask()
    expect(state()).toMatchObject({ trial: 'retry', uses: 0, isOn: false })
    expect(() => decide('keep')).toThrow()
    mode = 'normal'
    await ask()
    expect(JSON.stringify(requests.at(-1))).not.toContain(mark)
    decide('try')
    expect((await ask()).text).toBe(mark)
    expect(state()).toMatchObject({ trial: 'review', uses: 1 })
  })

  it('ignores a late answer after withdrawal and keeps its text out of model history', async () => {
    mode = 'discard'
    await ask()
    expect(state()).toMatchObject({ trial: 'declined', uses: 0 })
    expect(() => decide('keep')).toThrow()
    mode = 'normal'
    await ask()
    expect(JSON.stringify(requests.at(-1))).not.toContain(mark)
  })

  it.each(['delete', 'edit', 'source'])('invalidates a receipt on %s', async action => {
    await ask()
    expect(state()?.trial).toBe('review')
    if (action === 'edit') await agent.chat({ actor, sessionId, message: 'A new task.', replaces: agent.listMessages(sessionId)[0]!.id })
    else agent.deleteSession(action === 'source' ? source : sessionId)
    expect(state()?.trial).toBe(action === 'source' ? 'declined' : 'retry')
    expect(state()?.trialChat).toBeUndefined()
    expect(() => decide('keep')).toThrow()
  })
})
