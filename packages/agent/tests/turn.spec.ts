import { afterEach, describe, expect, it, vi } from 'vitest'
import { NyxKernel, SystemPromptRegistry, ToolRegistry, defineTool } from '@nyx-os/kernel'
import { NyxLlmService, type LlmStreamEvent, type LlmStreamRequest } from '@nyx-os/llm'
import { NyxRouterService } from '@nyx-os/router'
import { NyxSentinelService } from '@nyx-os/sentinel'
import { NyxAgentService, type NyxAgentOptions } from '../src/index.ts'

const done = (stopReason = 'end_turn'): LlmStreamEvent => ({ type: 'done', stopReason, routeUsed: 'anthropic/test' })
const say = (text: string): LlmStreamEvent[] => [{ type: 'text-delta', delta: text }, done()]
const circle = (): LlmStreamEvent => ({ type: 'thinking-delta', delta: 'Let me think about that once more from the start. ' })
const runaway = (id = 'r'): LlmStreamEvent[] => Array.from({ length: 4000 }, () => ({ type: 'tool-input-delta', id, name: 'look', delta: 'time ' }))
/** What the program tells her about her last step, below all that she read before. */
const lastWords = ({ messages }: LlmStreamRequest): string => messages.at(-1)?.content ?? ''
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
    tools.register(defineTool({ name: 'look', description: '', parameters: { at: { type: 'integer' } }, execute: () => { looks += 1; return looks } }))
    const { steps, text } = await agent.chat({ message: 'Look around', maxSteps: 3 })
    expect({ steps, looks }).toEqual({ steps: 3, looks: 2 })
    // Another call in place of an answer gets one more try, and only one.
    expect(requests.map(request => /used all your steps/.test(lastWords(request)))).toEqual([false, false, true, true])
    expect(requests.map(request => /held no words/.test(lastWords(request)))).toEqual([false, false, false, true])
    // What comes before stays the same, so the provider doesn't read it all for the full price again.
    expect(new Set(requests.map(request => request.systemPrompt)).size).toBe(1)
    expect(text).toMatch(/Say "go on"/)
    // The conversation ends with an answer, so the next message fits after it.
    expect(agent.listMessages(agent.listSessions()[0]!.id).at(-1)).toMatchObject({ role: 'assistant', toolCalls: [] })
  })

  it('comes to an end when the time for one answer is over, but not while the owner thinks', async () => {
    const { agent, requests, sentinel, tools } = await boot((request, index) => /as long as one answer may take/.test(lastWords(request)) ? say('This is how far I got.') : call(index === 0 ? 'ask' : 'work'), { maxWorkMs: 150 })
    tools.register(defineTool({ name: 'ask', description: '', parameters: {}, execute: async (_args, { sessionId, runId, signal }) => sentinel.askOwner({ sessionId, toolName: 'ask', reason: 'May I?', detail: '', waitMs: 5000, ...(runId === undefined ? {} : { runId }) }, signal) }))
    let worked = 0
    // Advance the work clock independently of SQLite, scheduling and CI load.
    let elapsed = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
    try {
      tools.register(defineTool({ name: 'work', description: '', parameters: {}, execute: () => { elapsed += 60; return ++worked } }))
      const answer = agent.chat({ message: 'Work' })
      await vi.waitFor(() => expect(sentinel.pendingApprovals()).toHaveLength(1))
      elapsed += 400
      sentinel.decidePending(sentinel.pendingApprovals()[0]!.code, 'approve')
      expect((await answer).text).toBe('This is how far I got.')
    } finally { clock.mockRestore() }
    expect(worked).toBe(3)
    expect(requests.at(-1)?.tools).toBeUndefined()
    expect(requests.length).toBeLessThan(8)
  })

  it('does not ask again for an identical blocked call until another owner request', async () => {
    const { agent, requests, tools } = await boot((_request, index) => index === 2 || index === 4
      ? say('Finished.') : call('test_access', index === 1 ? { b: '2', a: '1' } : { a: '1', b: '2' }))
    tools.register(defineTool({ name: 'test_access', description: '', parameters: { a: { type: 'string' }, b: { type: 'string' } }, execute: () => 'ok' }))
    let decisions = 0
    kernel!.intercept('tools:pre-execute', async () => { decisions++; return { allow: false, reason: 'Denied' } })
    await agent.chat({ sessionId: 's', message: 'Try the operation.' })
    expect(decisions).toBe(1)
    expect(lastWords(requests[2]!)).toContain('already blocked')
    await agent.chat({ sessionId: 's', message: 'Try again.' })
    expect(decisions).toBe(2)
  })

  it('keeps a side effect warning after an edit without copying private tool arguments into the new request', async () => {
    const mark = 'private-freight-code'
    const { agent, requests, tools } = await boot((_request, index) => index ? say('Done.') : call('register_parcel', { code: mark }))
    tools.register(defineTool({ name: 'register_parcel', description: '', parameters: { code: { type: 'string' } }, execute: () => 'Registered.' }))
    await agent.chat({ sessionId: 's', message: 'Register it.' })
    const [question] = agent.listMessages('s')
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain(mark)
    await agent.chat({ sessionId: 's', message: 'Correction.', replaces: question!.id })
    expect(lastWords(requests.at(-1)!)).toContain('you already used register_parcel')
    expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain(mark)
    expect(JSON.stringify(agent.listMessages('s'))).not.toContain(mark)
  })

  it('thinks equally hard at every step, and writes down what the owner thought of it', async () => {
    const { agent, requests, tools } = await boot((_request, index) => index === 0 ? call('look') : say('Done.'))
    tools.register(defineTool({ name: 'look', description: '', parameters: {}, execute: () => 'a tree' }))
    const router = kernel!.require<NyxRouterService>('router')
    router.setRoleRoute('coordinator', { primaryRoute: 'anthropic/test', effort: 'high' })
    await agent.chat({ sessionId: 's', message: 'Look' })
    expect(requests.map(request => request.reasoningEffort)).toEqual(['high', 'high'])
    await agent.chat({ sessionId: 's', message: 'And now something else', reasoningEffort: 'low' })
    expect(requests.at(-1)?.reasoningEffort).toBe('low')
    expect(router.recentRuns().map(({ kind, route, steps, ended, verdict }) => [kind, route, steps, ended, verdict])).toEqual([['chat', 'anthropic/test', 1, 'done', ''], ['chat', 'anthropic/test', 2, 'done', 'went-on']])

    kernel!.require<NyxLlmService>('llm').setDriver('anthropic', async function* (_endpoint, { signal }) {
      yield { type: 'text-delta', delta: 'Well' }
      await new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => { reject(signal.reason as Error) }) })
    })
    const long = agent.chat({ sessionId: 's', message: 'Write a book' })
    await new Promise(end => setTimeout(end, 30))
    agent.abortSession('s')
    await expect(long).rejects.toThrow('Stopped by the owner')
    expect(router.recentRuns(1)).toMatchObject([{ ended: 'stopped', verdict: 'stopped' }])
  })

  it('takes nothing from an answer that was stopped, and asks again with the same request', async () => {
    const { agent, requests } = await boot((_request, index) => index === 0
      ? [...Array.from({ length: 500 }, circle), ...say('Never read.')]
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

  it('runs the calls that were complete when a later one ran away, and tells her about the one that was not', async () => {
    const seen: unknown[] = []
    const { agent, requests, tools } = await boot((_request, index) => index > 0
      ? say('Done.')
      : [
          { type: 'tool-input-delta', id: 'a', name: 'look', delta: '{"at"' }, { type: 'tool-input-delta', id: 'a', name: 'look', delta: ':"here"}' },
          { type: 'tool-input-delta', id: 'b', name: 'look', delta: '{"at":"th' },
          ...runaway(), { type: 'tool-call', call: { id: 'never', name: 'look', arguments: { at: 'never' } } }, done('tool_use'),
        ])
    tools.register(defineTool({ name: 'look', description: '', parameters: { at: { type: 'string' } }, execute: (args) => { seen.push(args); return 'seen' } }))
    await agent.chat({ message: 'Look' })
    expect(seen).toEqual([{ at: 'here' }])
    const results = requests[1]!.messages.filter(message => message.role === 'tool').map(message => message.content)
    expect(results).toHaveLength(3)
    expect(results.filter(result => /not a complete JSON object/.test(result))).toHaveLength(1)
    expect(results.filter(result => /"time ", repeated without end/.test(result))).toHaveLength(1)
  })

  it('stops after the third call in a row that ran away, and keeps the words that the owner has read', async () => {
    const { agent, requests, tools } = await boot((_request, index) => [{ type: 'text-delta', delta: `I look, ${index + 1}.` }, ...runaway(), done()])
    tools.register(defineTool({ name: 'look', description: '', parameters: {}, execute: () => 'seen' }))
    await expect(agent.chat({ message: 'Look' })).rejects.toThrow(/3 times in a row/)
    expect(requests).toHaveLength(3)
    const [session] = agent.listSessions()
    expect(agent.listMessages(session!.id).filter(message => message.role === 'assistant').map(message => message.content)).toEqual(['I look, 1.', 'I look, 2.', 'I look, 3.'])
  })

  it('says where it stands when even the last answer is empty', async () => {
    const { agent, tools } = await boot((request, index) => /used all your steps/.test(lastWords(request)) ? [done()] : call('look', { at: index }))
    tools.register(defineTool({ name: 'look', description: '', parameters: {}, execute: ({ at }: { at: number }) => at }))
    const { text, saidNothing } = await agent.chat({ message: 'Look', maxSteps: 2 })
    expect(text).toMatch(/Say "go on"/)
    // Whoever works with the text can tell that it isn't from her.
    expect(saidNothing).toBe(true)
  })

  it('answers with words when she is asked a second time at the end, and nobody reads of the first', async () => {
    const { agent, tools } = await boot(request => /held no words/.test(lastWords(request)) ? say('I looked twice, and it is saved.') : call('look'))
    tools.register(defineTool({ name: 'look', description: '', parameters: {}, execute: () => 'seen' }))
    const { text, steps, sessionId } = await agent.chat({ message: 'Look', maxSteps: 2 })
    expect({ text, steps }).toEqual({ text: 'I looked twice, and it is saved.', steps: 2 })
    expect(agent.listMessages(sessionId).map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(JSON.stringify(agent.listMessages(sessionId))).not.toMatch(/used all your steps|held no words/)
  })

  it('keeps neither a thought that went in circles nor the end of a text without end', async () => {
    const { agent, requests } = await boot((_request, index) => index > 0
      ? say('Yes.')
      : [{ type: 'thinking-delta', delta: 'One thought. ' }, ...Array.from({ length: 6000 }, (): LlmStreamEvent => ({ type: 'text-delta', delta: 'ha ' })), done()])
    const { sessionId, text } = await agent.chat({ message: 'Laugh' })
    expect(text).toMatch(/^(ha ){3}…\n\n\*I began to repeat myself/)
    await agent.chat({ sessionId, message: 'And?' })
    expect(JSON.stringify(requests[1]?.messages).length).toBeLessThan(600)
  })

  it('counts work that ran out of time as failed and says why', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      const { agent, tools } = await boot(() => call('sleep'), { maxWorkMs: 1000 })
      tools.register(defineTool({ name: 'sleep', description: '', parameters: {}, execute: async (_args, { signal }) => { await new Promise((_end, stop) => { signal?.addEventListener('abort', () => { stop(new Error('Aborted')) }) }) } }))
      const ends: unknown[] = []
      const work = agent.chat({ message: 'Work', onEvent: (event) => { if (event.type === 'failed') ends.push(event) } })
      const said = expect(work).rejects.toThrow(/took longer than one answer may take/)
      await vi.advanceTimersByTimeAsync(11 * 60_000)
      await said
      expect(ends).toMatchObject([{ status: 'failed', error: expect.stringMatching(/took longer/) }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets a long step go on when the owner writes, and brings its result', async () => {
    const results = ({ messages }: LlmStreamRequest): string[] => messages.filter(({ role }) => role === 'tool').map(({ content }) => content)
    const { agent, requests, tools } = await boot((_request, index) => index === 0 ? call('long') : say(index === 1 ? 'Hello to you.' : 'It says: found.'), { letGoAfterMs: 20 })
    let end = (_words: string): void => undefined
    let isAtWork = false
    tools.register(defineTool({ name: 'long', description: '', parameters: {}, execute: () => { isAtWork = true; return new Promise<string>((resolve) => { end = resolve }) } }))
    const first = agent.chat({ sessionId: 's', message: 'Look for long' })
    await expect.poll(() => isAtWork).toBe(true)
    expect((await agent.chat({ sessionId: 's', message: 'Hello' })).text).toBe('Hello to you.')
    expect(results(requests[1]!)[0]).toMatch(/^\[Not done yet\] This step goes on by itself/)
    expect(agent.openRuns('s')).toMatchObject([{ status: 'running' }])
    end('found')
    expect((await first).text).toBe('It says: found.')
    expect(results(requests[2]!)[1]).toBe('found')
  })

  it.each([false,true])('retains a live worker through new evidence, respecting optional budgets (%s)',async bounded=>{
    let root=0,child=0
    const {agent,tools,requests}=await boot(request=>{
      if (request.sessionId?.includes(':sub:')) {
        if (++child<=14 && !lastWords(request).includes('used all your steps')) return call('read_piece',{part:child})
        return say('Here is what I checked.')
      }
      return root++===0 ? call('subagent_delegate',{task:'Review the pieces',...(bounded ? {maxSteps:4} : {})}) : say('Reviewed.')
    },{registerTools:true,letGoAfterMs:30000})
    const read=vi.fn(({part})=>'part number '+String(part))
    tools.register(defineTool({name:'read_piece',description:'Read one piece.',parameters:{part:{type:'integer'}},execute:read}))
    await agent.chat({sessionId:'app-main',message:'Check the records',allowedTools:new Set(['subagent_delegate','read_piece'])})
    expect(read).toHaveBeenCalledTimes(bounded ? 3 : 14)
    const jobs=requests.filter(req=>req.sessionId?.includes(':sub:'))
    expect(jobs[0]?.tools?.filter(t=>t.name==='ask_nyx')).toHaveLength(1)
    expect(jobs[0]?.messages.at(-1)?.content).toContain('Review the pieces')
  })

  it.each(['answered','needs_owner','blocked','invalid'])('routes worker uncertainty to the tool-free coordinator: %s', async verdict => {
    let owner=0, child=0, reviews=0
    const {agent,requests,sentinel,tools}=await boot(request=>{
      if (request.systemPrompt?.includes('You are Nyx coordinating a worker')) {
        reviews++
        return say(verdict==='invalid' ? 'not json' : JSON.stringify({status:verdict,answer:'Choose a reversible option.'}))
      }
      if (request.sessionId?.includes(':sub:')) {
        if (!child++) return call('ask_nyx',{question:'Use the portable format?'})
        if (child===2) return call('needs_owner_approval')
        return say('Report for the coordinator.')
      }
      return !owner++ ? call('subagent_delegate',{task:'Make a draft'}) : say('I reviewed the draft.')
    }, { registerTools:true, letGoAfterMs:30000 })
    const run=vi.fn()
    tools.register(defineTool({name:'needs_owner_approval',description:'Test operation',parameters:{},needsYes:()=> 'Owner only',execute:run}))
    const result=await agent.chat({sessionId:'app-main',message:'Prepare an offline report',allowedTools:new Set(['subagent_delegate','needs_owner_approval'])})
    expect(result.text).toBe('I reviewed the draft.')
    expect(reviews).toBe(1)
    expect(requests[0]?.tools?.some(t=>t.name==='ask_nyx')).toBe(false)
    const workers=requests.filter(r=>r.sessionId?.includes(':sub:'))
    expect(workers[0]?.tools?.some(t=>t.name==='ask_nyx')).toBe(true)
    expect(workers[0]?.tools?.some(t=>t.name==='bash_exec')).toBe(false)
    const review=requests.find(r=>r.systemPrompt?.includes('You are Nyx coordinating a worker'))!
    expect(review.tools?.length ?? 0).toBe(0)
    expect(review.messages).toHaveLength(1)
    expect(review.messages[0]?.content).toContain('Prepare an offline report')
    expect(review.messages[0]?.content).toContain('Use the portable format?')
    expect(JSON.stringify(workers[1]?.messages)).toContain(verdict==='invalid'?'blocked':verdict)
    expect(JSON.stringify(workers.at(-1)?.messages)).toContain('No action taken')
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain('notRun')
    expect(JSON.stringify(requests.at(-1)?.messages).includes('needsOwner')).toBe(verdict==='needs_owner')
    expect(run).not.toHaveBeenCalled()
    expect(sentinel.pendingApprovals()).toEqual([])
    expect(sentinel.recentApprovals()).toEqual([])
  })

  it('passes on to a helper what the owner adds while it works, and says how far it is', async () => {
    const answers = { main: 0, helper: 0 }
    const { agent, requests, tools } = await boot(({ messages }) => {
      const isHelper = messages[0]?.content.includes('Find a flight') === true
      const id = /step_\d+_\d+/.exec(JSON.stringify(messages))?.[0] ?? ''
      if (isHelper) return answers.helper++ === 0 ? call('long') : say(messages.some(({ content }) => content.includes('Only in May')) ? 'In May for 312 euros.' : 'For 200 euros.')
      return [call('subagent_delegate', { task: 'Find a flight' }), call('step_change', { id, do: 'look' }), call('step_change', { id, do: 'say', words: 'Only in May' }), say('I passed it on.'), say('In May for 312 euros.')][answers.main++] ?? say('?')
    }, { letGoAfterMs: 20, registerTools: true })
    let end = (_words: string): void => undefined
    let isAtWork = false
    tools.register(defineTool({ name: 'long', description: '', parameters: {}, execute: () => { isAtWork = true; return new Promise<string>((resolve) => { end = resolve }) } }))
    const first = agent.chat({ sessionId: 's', message: 'A flight, please' })
    await expect.poll(() => isAtWork).toBe(true)
    expect((await agent.chat({ sessionId: 's', message: 'Only in May' })).text).toBe('I passed it on.')
    const steps = requests.at(-1)?.messages.filter(({ role }) => role === 'tool').map(({ content }) => content) ?? []
    expect(steps[1]).toContain('"didLast":["long {}"]')
    expect(steps[2]).toMatch(/^\[#\d+\]\n\{"passedOn":true\}$/)
    end('here')
    expect((await first).text).toBe('In May for 312 euros.')
  })

  it('stands still for everybody in the line while the owner thinks about a helper\'s question, and gives a helper no more time than is left', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      const prompts: string[] = []
      const { agent, sentinel, tools } = await boot((request) => {
        const words = JSON.stringify(request.messages)
        const isLast = /as long as one answer may take/.test(lastWords(request))
        prompts.push(`${words.includes('For the helper') ? 'helper' : 'she'}${isLast ? ' last' : ''}`)
        if (isLast) return say('This is how far I got.')
        if (words.includes('For the helper')) return call(words.includes('May I') || words.includes('approve') ? 'work' : 'ask')
        return words.includes('"tool"') ? say('All done.') : call('hand')
      }, { maxWorkMs: 60_000 })
      tools.register(defineTool({ name: 'work', description: '', parameters: {}, execute: async () => { await new Promise(end => setTimeout(end, 25_000)); return `${performance.now()}` } }))
      tools.register(defineTool({ name: 'ask', description: '', parameters: {}, execute: async (_args, { sessionId, runId, signal }) => sentinel.askOwner({ sessionId, toolName: 'ask', reason: 'May I?', detail: '', waitMs: 3_600_000, ...(runId === undefined ? {} : { runId }) }, signal) }))
      tools.register(defineTool({ name: 'hand', description: '', parameters: {}, execute: async (_args, { runId }) => {
        await new Promise(end => setTimeout(end, 30_000))
        return (await agent.chat({ message: 'For the helper', sessionId: 'tm:helper', actor: 'teammate:x', ...(runId === undefined ? {} : { forRunId: runId }) })).text
      } }))
      const answer = agent.chat({ message: 'Work' })
      await vi.advanceTimersByTimeAsync(20 * 60_000)
      const [question] = sentinel.pendingApprovals()
      sentinel.decidePending(question?.code ?? '', 'approve')
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect((await answer).text).toBe('This is how far I got.')
      // Half of her minute was over, so the helper worked twice and then came to its end. The owner's twenty minutes don't count.
      expect(prompts).toEqual(['she', 'helper', 'helper', 'helper', 'helper last', 'she last'])
    } finally {
      vi.useRealTimers()
    }
  })
})
