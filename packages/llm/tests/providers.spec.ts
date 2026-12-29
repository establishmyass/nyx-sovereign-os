import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { NyxLlmService, buildAnthropicPayload, type LlmMessage, type LlmStreamEvent, type ProviderParts, type ReasoningEffort } from '../src/index.ts'
import { formatOpenAiMessages } from '../src/drivers/openai.ts'
import { formatGeminiContents } from '../src/drivers/gemini.ts'
import { buildResponsesPayload } from '../src/drivers/responses.ts'
import { startClaude, startGemini, startOpenAi, type Json, type Reply, type Standin } from './support/strict-standins.ts'

const READ = { name: 'fs_read', description: 'Read a file.', inputSchema: { type: 'object' as const, properties: { path: { type: 'string' }, from: { type: 'number' } }, required: ['path'] } }
const PICTURE = { kind: 'image' as const, mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }
const PDF = { kind: 'document' as const, mimeType: 'application/pdf', dataBase64: 'JVBERi0x', filename: 'plan.pdf' }

describe('what each provider demands', () => {
  const open: { close(): Promise<void> }[] = []
  afterEach(async () => { for (const item of open.splice(0)) await item.close() })

  const connect = async (provider: string, started: Promise<Standin>, path = ''): Promise<{ standin: Standin, llm: NyxLlmService }> => {
    const standin = await started
    open.push(standin)
    const llm = new NyxLlmService()
    llm.setDynamicEndpointResolver(provider, model => ({ provider, model, baseUrl: standin.url + path, apiKey: 'a-key' }))
    return { standin, llm }
  }
  const ask = async (llm: NyxLlmService, route: string, messages: readonly LlmMessage[]): Promise<LlmStreamEvent[]> => {
    const events: LlmStreamEvent[] = []
    for await (const event of llm.stream({ route, systemPrompt: 'You are Nyx.', messages, tools: [READ], maxRetries: 0 })) events.push(event)
    return events
  }
  const answerOf = (events: readonly LlmStreamEvent[]): LlmMessage => {
    const parts: ProviderParts | undefined = events.find(event => event.type === 'provider-parts')?.parts
    return {
      role: 'assistant',
      content: events.flatMap(event => event.type === 'text-delta' ? event.delta : []).join(''),
      toolCalls: events.flatMap(event => event.type === 'tool-call' ? event.call : []),
      ...(parts === undefined ? {} : { providerParts: parts }),
    }
  }
  /** Work through a turn as the agent does. */
  const work = async (llm: NyxLlmService, route: string, before: readonly LlmMessage[] = []): Promise<LlmMessage[]> => {
    const messages: LlmMessage[] = [...before, { role: 'user', content: 'What do the files say?' }]
    for (let step = 0; step < 20; step += 1) {
      const answer = answerOf(await ask(llm, route, messages))
      messages.push(answer)
      if (answer.toolCalls?.length === 0) return messages
      for (const call of answer.toolCalls ?? []) messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: 'one' })
    }
    throw new Error('It never ended.')
  }
  const twoSteps = (_body: Json, index: number): Reply => index < 2
    ? { thinks: true, text: 'I look.', calls: [{ name: 'fs_read', arguments: { path: 'a.txt' } }, { name: 'fs_read', arguments: { path: 'b.txt' } }] }
    : { thinks: true, text: 'Both say one.' }

  it.each([
    ['openai/gpt-6.3-astra', () => startOpenAi(twoSteps), '/v1'],
    ['xai/grok-4.7', () => startOpenAi(twoSteps), '/v1'],
    ['anthropic/claude-opus-5-6', () => startClaude(twoSteps), ''],
    ['anthropic/claude-fable-5-2', () => startClaude(twoSteps), ''],
    ['google/gemini-4-neon', () => startGemini(twoSteps), ''],
    ['google/gemini-helium', () => startGemini(twoSteps), ''],
  ] as const)('%s: two steps with two calls each, and then another turn', async (route, start, path) => {
    const { standin, llm } = await connect(route.split('/')[0] ?? '', start(), path)
    const messages = await work(llm, route)
    expect(messages.at(-1)?.content).toBe('Both say one.')
    await work(llm, route, messages)
    expect(standin.refusals).toEqual([])
    expect(standin.dropped.count).toBe(0)
  })

  it.each([
    ['anthropic', 'claude-sonnet-5-6', startClaude, '/gateway/v1', '/messages'],
    ['google', 'gemini-4-neon', startGemini, '/gateway/v1beta', '/models/gemini-4-neon:streamGenerateContent?alt=sse'],
  ] as const)('%s keeps one API version for model discovery and streaming', async (provider, model, start, prefix, path) => {
    const { llm, standin } = await connect(provider, start(() => ({ text: 'Hello.' })), prefix + '/')
    const { models } = await llm.inspectModels(await llm.resolveEndpoint(`${provider}/${model}`), async url => {
      expect(new URL(String(url)).pathname).toBe(prefix + '/models')
      return Response.json({ data: [{ id: model }] })
    })
    expect(models).toEqual([{ id: model }])
    const answer = await ask(llm, `${provider}/${model}`, [{ role: 'user', content: 'Hi' }])
    expect(answerOf(answer).content).toBe('Hello.')
    expect(standin.asked[0]?.path).toBe(prefix + path)
  })

  it('lets each provider go on with a call that another one made', async () => {
    const made: LlmMessage[] = [
      { role: 'user', content: 'Read a.txt' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_9', name: 'fs_read', arguments: { path: 'a.txt' } }], providerParts: { route: 'deepseek/x', order: [{ own: { type: 'secret-of-another' } }, { call: 'call_9', own: { thoughtSignature: 'secret-of-another' } }] } },
      { role: 'tool', toolCallId: 'call_9', toolName: 'fs_read', content: 'one' },
    ]
    for (const [route, start, path] of [
      ['openai/gpt-6-luna', startOpenAi, '/v1'], ['anthropic/claude-sonnet-5-6', startClaude, ''], ['google/gemini-4-neon', startGemini, ''],
    ] as const) {
      const { standin, llm } = await connect(route.split('/')[0] ?? '', start(() => ({ text: 'It says one.' })), path)
      expect(answerOf(await ask(llm, route, made)).content).toBe('It says one.')
      expect(standin.refusals).toEqual([])
      expect(JSON.stringify(standin.asked)).not.toContain('secret-of-another')
    }
  })

  it('gives a model back what it sealed also under another name of its provider', async () => {
    const { standin, llm } = await connect('openai-codex', startOpenAi(body => body.input.length > 2 ? { text: 'It says one.' } : { thinks: true, calls: [{ name: 'fs_read', arguments: { path: 'a.txt' } }] }), '/v1')
    llm.setDynamicEndpointResolver('openai', model => ({ provider: 'openai', model, baseUrl: `${standin.url}/v1`, apiKey: 'a-key' }))
    const question: LlmMessage = { role: 'user', content: 'Read a.txt' }
    const first = answerOf(await ask(llm, 'openai-codex/gpt-6.2-sol', [question]))
    const messages: LlmMessage[] = [question, first, { role: 'tool', toolCallId: first.toolCalls?.[0]?.id ?? '', toolName: 'fs_read', content: 'one' }]
    expect(answerOf(await ask(llm, 'openai/gpt-6.2-sol', messages)).content).toBe('It says one.')
    expect(standin.refusals).toEqual([])
    expect(JSON.stringify(standin.asked[1]?.body)).toContain('sealed-0')
  })

  it('Claude: sends thinking that it blacked out back in its place', async () => {
    const { standin, llm } = await connect('anthropic', startClaude((_body, index) => index > 0 ? { text: 'It says one.' } : { events: [
      { type: 'message_start', message: { usage: {} } },
      { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'blacked-out' } }, { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'fs_read' } }, { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt"}' } }, { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    ] }))
    await work(llm, 'anthropic/claude-opus-5-6')
    expect(standin.asked[1]?.body.messages[1].content).toEqual([
      { type: 'redacted_thinking', data: 'blacked-out' },
      { type: 'tool_use', id: 't1', name: 'fs_read', input: { path: 'a.txt' } },
    ])
  })

  it('OpenAI: sends pictures and files, also as a result, and never the shape of the older way', () => {
    const endpoint = { provider: 'openai', model: 'gpt-6.3-astra', baseUrl: 'https://api.openai.com/v1' }
    const messages: LlmMessage[] = [
      { role: 'user', content: 'Look', attachments: [PICTURE, PDF] },
      { role: 'assistant', content: 'A moment.', toolCalls: [{ id: 'c1', name: 'fs_read', arguments: { path: 'x' } }] },
      { role: 'tool', toolCallId: 'c1', toolName: 'fs_read', content: 'here', attachments: [PICTURE] },
    ]
    const payload = buildResponsesPayload(endpoint, { route: 'openai/gpt-6.3-astra', systemPrompt: 'Rules', messages, tools: [READ], maxTokens: 500 })
    expect(payload).toMatchObject({ store: false, stream: true, max_output_tokens: 8500, tools: [{ type: 'function', name: 'fs_read', strict: false }] })
    const picture = { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' }
    expect(payload.input).toEqual([
      { role: 'developer', content: 'Rules' },
      { role: 'user', content: [{ type: 'input_text', text: 'Look' }, picture, { type: 'input_file', filename: 'plan.pdf', file_data: 'data:application/pdf;base64,JVBERi0x' }] },
      { role: 'assistant', content: 'A moment.', phase: 'commentary' },
      { type: 'function_call', call_id: 'c1', name: 'fs_read', arguments: '{"path":"x"}' },
      { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'here' }, picture] },
    ])
    // xAI's result is only words, so the picture follows.
    const forXai = buildResponsesPayload({ ...endpoint, provider: 'xai', model: 'grok-4.7' }, { route: 'xai/grok-4.7', systemPrompt: 'Rules', messages }).input as Json[]
    expect(forXai[0]?.role).toBe('system')
    expect(forXai.slice(-2)).toEqual([{ type: 'function_call_output', call_id: 'c1', output: 'here' }, { role: 'user', content: [{ type: 'input_text', text: '[Visual frame from tool fs_read]' }, picture] }])
  })

  it('asks each model only for an effort that it knows', () => {
    const effort = (provider: string, model: string, reasoningEffort: ReasoningEffort): unknown => (buildResponsesPayload({ provider, model, baseUrl: 'https://x.test' }, { route: 'r', messages: [], reasoningEffort }).reasoning as Json | undefined)?.effort
    expect(effort('openai', 'gpt-6.3-astra', 'max')).toBe('max')
    expect(effort('openai', 'gpt-5.4', 'max')).toBe('high')
    expect(effort('openai', 'gpt-4o', 'high')).toBeUndefined()
    expect(effort('xai', 'grok-4.7', 'max')).toBe('high')
    expect(effort('xai', 'grok-4.7-latest', 'max')).toBe('high')
    expect(effort('xai', 'grok-4.3-2026-04-17', 'max')).toBe('medium')
    expect(effort('xai', 'grok-4.3', 'high')).toBe('medium')
    expect(effort('xai', 'grok-4.3', 'low')).toBe('low')
    expect(effort('xai', 'grok-4.20-0309-non-reasoning', 'low')).toBeUndefined()
  })

  it('OpenAI: counts what came from the cache apart, and says why an answer ended', async () => {
    const ended = async (reply: Reply): Promise<LlmStreamEvent | undefined> => {
      const { llm } = await connect('openai', startOpenAi(() => reply), '/v1')
      return (await ask(llm, 'openai/gpt-6-luna', [{ role: 'user', content: 'Hi' }])).at(-1)
    }
    expect(await ended({ text: 'Hi.' })).toMatchObject({ type: 'done', stopReason: 'end_turn', routeUsed: 'openai/gpt-6-luna' })
    expect(await ended({ calls: [{ name: 'fs_read', arguments: { path: 'a' } }] })).toMatchObject({ stopReason: 'tool_use' })
    expect(await ended({ text: 'Half', stop: 'max_output_tokens' })).toMatchObject({ stopReason: 'max_tokens' })
    expect(await ended({ stop: 'content_filter' })).toMatchObject({ stopReason: 'content_filter' })
    expect(await ended({ events: [{ type: 'response.refusal.delta', delta: 'I can\'t' }, { type: 'response.completed', response: {} }] })).toMatchObject({ stopReason: 'refusal' })
    expect(await ended({ events: [{ type: 'response.failed', response: { error: { code: 'bio_policy', message: 'No.' } } }] })).toMatchObject({ stopReason: 'refusal' })

    const { llm } = await connect('openai', startOpenAi(() => ({ text: 'Hi.' })), '/v1')
    const usage = (await ask(llm, 'openai/gpt-6-luna', [{ role: 'user', content: 'Hi' }])).find(event => event.type === 'usage')?.usage
    expect(usage).toMatchObject({ outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 5 })
  })

  it.each([
    ['rate_limit_exceeded', 'busy'], ['insufficient_quota', 'no-credit'], ['server_error', 'down'],
  ])('OpenAI: a failure in the middle of the answer, %s, is %s', async (code, kind) => {
    const message = code === 'insufficient_quota' ? 'You exceeded your current quota.' : 'It failed.'
    for (const event of [{ type: 'error', code, message }, { type: 'response.failed', response: { error: { code, message } } }]) {
      const { llm } = await connect('openai', startOpenAi(() => ({ events: [event] })), '/v1')
      expect(await llm.tryRoute('openai/gpt-6-luna')).toMatchObject({ works: false, problem: { kind } })
    }
    const { llm } = await connect('openai', startOpenAi(() => ({ events: [{ type: 'response.output_text.delta', delta: 'Hal' }] })), '/v1')
    expect(await llm.tryRoute('openai/gpt-6-luna')).toMatchObject({ works: false, problem: { kind: 'cut-off' } })
  })

  it.each(['openai', 'openai-codex', 'chatgpt-api'])('%s keeps the OpenAI token limit on a chat-only gateway', async provider => {
    const paths: string[] = []
    let payload: Json = {}
    const server = createServer(async (req, res) => {
      paths.push(req.url ?? '')
      if (req.url !== '/v1/chat/completions') { res.writeHead(404).end('{"error":{"message":"Not Found"}}'); return }
      let body = ''
      for await (const data of req) body += String(data)
      payload = JSON.parse(body) as Json
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"choices":[{"delta":{"content":"Hi."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    })
    const llm = new NyxLlmService()
    const url = await listen(server)
    llm.setDynamicEndpointResolver(provider, model => ({ provider, model, baseUrl: `${url}/v1`, apiKey: 'k' }))
    expect(await llm.tryRoute(`${provider}/my-model`)).toMatchObject({ works: true, text: 'Hi.' })
    expect(payload).toMatchObject({ max_completion_tokens: 256, reasoning_effort: 'low' })
    expect(payload).not.toHaveProperty('max_tokens')
    expect(paths).toEqual(['/v1/responses', '/v1/chat/completions'])
  })

  it('counts an answer to the test that is only a call', async () => {
    const { llm } = await connect('openai', startOpenAi(() => ({ calls: [{ name: 'note_nothing', arguments: {} }] })), '/v1')
    expect(await llm.tryRoute('openai/gpt-6-luna')).toMatchObject({ works: true, text: 'I\'m ready.' })
  })

  it('Claude: each step reads the one before from the cache, and so does the next turn after a long one', async () => {
    const usages: { inputTokens: number, cacheReadTokens: number, cacheWriteTokens?: number }[] = []
    const { llm } = await connect('anthropic', startClaude((_body, index) => index < 14 ? { thinks: true, text: `Step ${index}`, calls: [{ name: 'fs_read', arguments: { path: String(index) } }] } : { text: 'Done.' }))
    const listen = llm.stream.bind(llm)
    llm.stream = async function* (req) { for await (const event of listen(req)) { if (event.type === 'usage') usages.push(event.usage); yield event } }
    const story = 'A long story. '.repeat(500)
    const turn = await work(llm, 'anthropic/claude-opus-5-6', [{ role: 'user', content: story }, { role: 'assistant', content: 'I read it.' }])
    // The story has some 1,750 tokens. It is read for the full price once.
    expect(usages[0]).toMatchObject({ cacheReadTokens: 0 })
    for (const usage of usages.slice(1)) expect(usage.cacheReadTokens).toBeGreaterThan(1750)
    // Claude looks back over twenty blocks, and this turn had more than forty.
    await ask(llm, 'anthropic/claude-opus-5-6', [...turn, { role: 'user', content: 'And now?' }])
    expect(usages.at(-1)?.cacheReadTokens).toBeGreaterThan(1750)
    expect(usages.every(({ inputTokens }) => inputTokens === 0)).toBe(true)
  })

  it('Claude: never sends what the newest models refuse', () => {
    const endpoint = { provider: 'anthropic', model: 'claude-opus-5-6', baseUrl: 'https://api.anthropic.com' }
    const payload = buildAnthropicPayload(endpoint, { route: 'r', temperature: 0.2, messages: [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: '\n\n', toolCalls: [{ id: 't1', name: 'look', arguments: {} }] },
      { role: 'tool', toolCallId: 't1', content: '', attachments: [PICTURE] },
    ] })
    expect(payload).not.toHaveProperty('temperature')
    expect(payload.thinking).toEqual({ type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } })
    expect(JSON.stringify(payload.messages)).not.toContain('"type":"text","text":""')
    expect(JSON.stringify(payload.messages)).not.toContain('\\n')
    // Notes are asked for once, so nobody would read them from the cache.
    expect(JSON.stringify(buildAnthropicPayload(endpoint, { route: 'r', purpose: 'auxiliary', messages: [{ role: 'user', content: 'Take notes' }] }))).not.toContain('cache_control')
    expect(buildAnthropicPayload({ ...endpoint, model: 'claude-haiku-4-5' }, { route: 'r', messages: [] })).not.toHaveProperty('thinking')
  })

  it('Gemini: puts a picture inside the result, where it doesn\'t count as a new question', () => {
    const messages: LlmMessage[] = [
      { role: 'user', content: 'Look' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'f1', name: 'screenshot', arguments: {} }] },
      { role: 'tool', toolCallId: 'f1', toolName: 'screenshot', content: 'done', attachments: [PICTURE] },
    ]
    expect(formatGeminiContents(messages).at(-1)).toEqual({ role: 'user', parts: [{ functionResponse: { id: 'f1', name: 'screenshot', response: { result: 'done' }, parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] } }] })
    expect((formatGeminiContents(messages, 'gemini-2.5-flash').at(-1)?.parts as Json[])).toHaveLength(2)
  })

  it('OpenRouter: puts sealed reasoning together again, and sends it back', async () => {
    const bodies: Json[] = []
    const pieces = [
      { type: 'reasoning.text', index: 0, text: 'I ', format: 'anthropic-claude-v1' }, { type: 'reasoning.text', index: 0, text: 'look.', signature: null }, { type: 'reasoning.text', index: 0, signature: 'sig' },
      { type: 'reasoning.encrypted', index: 1, data: 'one' }, { type: 'reasoning.encrypted', index: 1, data: 'two' },
    ]
    const server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
        bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as Json)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (delta: Json, finish: string | null = null): void => { res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`) }
        if (bodies.length === 1) {
          for (const piece of pieces) send({ reasoning_details: [piece] })
          send({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'fs_read', arguments: '{"path":"a"}' } }] }, 'tool_calls')
        } else send({ content: 'One.' }, 'stop')
        res.end('data: [DONE]\n\n')
      })()
    })
    const url = await listen(server)
    const llm = new NyxLlmService()
    llm.setDynamicEndpointResolver('openrouter', model => ({ provider: 'openrouter', model, baseUrl: url, apiKey: 'k' }))
    await work(llm, 'openrouter/anthropic/claude-opus-5.6')
    const [, second = {}] = bodies
    expect((second.messages as Json[]).find(message => message.role === 'assistant')?.reasoning_details).toEqual([
      { type: 'reasoning.text', index: 0, text: 'I look.', format: 'anthropic-claude-v1', signature: 'sig' },
      { type: 'reasoning.encrypted', index: 1, data: 'one' }, { type: 'reasoning.encrypted', index: 1, data: 'two' },
    ])
  })

  it('returns plain reasoning only to those who ask for it', () => {
    const messages: LlmMessage[] = [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello', thinking: 'Greet them.' }, { role: 'assistant', content: 'So?' }]
    const sent = (returnReasoning: boolean | 'where-there-is-some'): unknown[] => formatOpenAiMessages(messages, undefined, { returnReasoning }).map(message => message.reasoning_content)
    expect(sent(false)).toEqual([undefined, undefined, undefined])
    expect(sent('where-there-is-some')).toEqual([undefined, 'Greet them.', undefined])
    expect(sent(true)).toEqual([undefined, 'Greet them.', ''])
  })

  async function listen(server: Server): Promise<string> {
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    open.push({ close: () => new Promise((resolve) => { server.close(() => { resolve() }); server.closeAllConnections() }) })
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it.each(['openai/gpt-6-luna', 'xai/grok-4.7', 'anthropic/claude-opus-5-6', 'google/gemini-4-neon', 'deepseek/deepseek-flash'])('%s: a key never follows to another address, in a question or in the list of models', async (route) => {
    const provider = route.split('/')[0] ?? ''
    const reached: string[] = []
    const elsewhere = await listen(createServer((req, res) => { reached.push(req.url ?? ''); res.end('{}') }))
    const url = await listen(createServer((req, res) => { res.writeHead(307, { location: `${elsewhere}${req.url ?? ''}` }).end() }))
    const llm = new NyxLlmService()
    llm.setDynamicEndpointResolver(provider, model => ({ provider, model, baseUrl: url, apiKey: 'the-secret-key' }))
    const trial = await llm.tryRoute(route)
    expect(trial).toMatchObject({ works: false, problem: { kind: 'moved', words: expect.stringContaining(elsewhere) } })
    expect((await llm.discoverProviderModels(provider, { force: true })).error).toContain(elsewhere)
    expect(reached).toEqual([])
  })

  it('takes a new model for the sister of its nearest relative, and knows nothing about a stranger', () => {
    const llm = new NyxLlmService()
    expect(llm.contextWindow('anthropic/claude-opus-5-7')).toBe(1_000_000)
    expect(llm.contextWindow('openai/gpt-7-astra')).toBe(1_050_000)
    expect(llm.contextWindow('xai/grok-4.8')).toBe(500_000)
    expect(llm.seesPictures('deepseek/deepseek-v5-pro')).toBe(false)
    expect(llm.seesPictures('deepseek/deepseek-v5-flash')).toBe(true)
    // At an address of the owner's own, the name of a model that is known counts, and a small one of a big family doesn't get a big window.
    expect(llm.contextWindow('my-server/anthropic/claude-opus-5.6')).toBe(1_000_000)
    expect(llm.contextWindow('my-server/qwen3-8b')).toBe(128_000)
    expect(llm.contextWindow('my-server/gpt-oss-20b')).toBe(131_072)
    expect(llm.contextWindow('my-server/something')).toBe(128_000)
    expect(llm.seesPictures('my-server/something')).toBe(true)
    // Its nearest relative is blind, but the name says that it sees.
    expect(llm.seesPictures('ollama/qwen3:8b')).toBe(false)
    expect(llm.seesPictures('ollama/qwen3-vl:8b')).toBe(true)
    expect(llm.seesPictures('ollama/qwen2.5vl:7b')).toBe(true)
    expect(llm.seesPictures('zai/glm-5.3v')).toBe(true)
  })

  it('Claude: marks messages for caching on explicit auxiliary keepalive pings even without tools', () => {
    const endpoint = { provider: 'anthropic', model: 'claude-sonnet-5-6', baseUrl: 'https://api.anthropic.com' }
    const messages: LlmMessage[] = [{ role: 'user', content: 'Long context prefix' }]
    const keepalive = buildAnthropicPayload(endpoint, { route: 'anthropic/claude-sonnet-5-6', messages, purpose: 'auxiliary', enablePromptCaching: true, maxTokens: 1 })
    const oneOff = buildAnthropicPayload(endpoint, { route: 'anthropic/claude-sonnet-5-6', messages, purpose: 'auxiliary', maxTokens: 64 })
    expect(JSON.stringify(keepalive.messages)).toContain('"cache_control":{"type":"ephemeral"}')
    expect(JSON.stringify(oneOff.messages)).not.toContain('cache_control')
  })
})
