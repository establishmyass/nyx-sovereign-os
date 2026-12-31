import { describe, expect, it, vi } from 'vitest'
import { NyxLlmService, type LlmStreamEvent, type LlmStreamRequest } from '../src/index.ts'
import { iterateSseData } from '../src/sse.ts'

const endpoint = (provider: string, fetchFn: typeof fetch): NyxLlmService => {
  const llm = new NyxLlmService()
  llm.setDynamicEndpointResolver(provider, model => ({
    provider, model, baseUrl: 'https://model.example/v1', apiKey: 'standin', fetchFn,
  }))
  return llm
}
const ask = (provider: string): LlmStreamRequest => ({ route: provider + '/model', messages: [{ role: 'user', content: 'hi' }] })
const event = (body: unknown): string => 'data: ' + JSON.stringify(body) + '\n\n'
const say = (text: string): string => event({ choices: [{ delta: { content: text } }] })
const done = 'data: [DONE]\n\n'

describe('Model event boundaries', () => {
  it('waits for maximum effort before headers and still respects an explicit shorter timeout', async () => {
    vi.useFakeTimers()
    try {
      const llm = endpoint('deepseek', async (_url, init) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 130_000)
          init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal?.reason) }, { once: true })
        })
        return new Response(say('received') + done)
      })
      const req = { ...ask('deepseek'), maxRetries: 0, reasoningEffort: 'max' as const }
      const answer = llm.complete(req)
      await vi.advanceTimersByTimeAsync(130_001)
      expect((await answer).text).toBe('received')
      const waiting = expect(llm.complete({ ...req, patienceMs: 50 })).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(51)
      await waiting
    } finally { vi.useRealTimers() }
  })

  it.each(['\n', '\r', '\r\n'])('assembles multiline JSON before parsing, including byte-split UTF-8 and %j', async newline => {
    const stream = [
      '\uFEFF: connecting', '', 'event: message', 'data: {"choices": [', ': heartbeat',
      'data: {"delta":{"content":"价格为"}}]}', '', 'data: {"choices":[{"delta":{"content":',
      'data:"120"}}]}', '', 'data: {"choices":[{"delta":{"content":"美元"}}]}', '', 'data: [DONE]',
    ].join(newline)
    const llm = endpoint('deepseek', async () => new Response(new ReadableStream({
      start(controller) {
        for (const byte of new TextEncoder().encode(stream)) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })))
    expect((await llm.complete(ask('deepseek'))).text).toBe('价格为120美元')
  })

  it('preserves line-only compatible gateways when every line is a complete event', async () => {
    const llm = endpoint('deepseek', async () => new Response((say('One ') + say('two') + done).replaceAll('\n\n', '\n')))
    expect((await llm.complete(ask('deepseek'))).text).toBe('One two')
  })

  it('ends the underlying read on abort even for a custom transport that ignores the signal', async () => {
    let cancelled = 0
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled++ } })
    const controller = new AbortController()
    const read = iterateSseData(body, controller.signal).next()
    controller.abort(new Error('Stop now'))
    await expect(read).rejects.toThrow('Stop now')
    expect(cancelled).toBe(1)
    expect(body.locked).toBe(false)
  })

  it('stops at the provider terminator without waiting for the connection to close', async () => {
    let cancelled = 0
    const llm = endpoint('anthropic', async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          event({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }) + event({ type: 'message_stop' }),
        ))
      },
      cancel() { cancelled++ },
    })))
    await expect(llm.complete({ ...ask('anthropic'), patienceMs: 1000 })).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(cancelled).toBe(1)
  })
})

describe('No complete actions or success from corrupt streams', () => {
  const fn = { name: 'lookup', arguments: '{}' }
  const input = { id: 'a', name: 'lookup' }
  const replies = [
    ['deepseek', event({ choices: [{ delta: { tool_calls: [{ id: 'a', function: fn }] } }] }), done],
    ['anthropic', event({ type: 'content_block_start', content_block: { type: 'tool_use', ...input } }) +
      event({ type: 'content_block_stop' }), event({ type: 'message_delta', delta: { stop_reason: 'tool_use' } })],
    ['google', event({ candidates: [{ content: { parts: [{ functionCall: { ...input, args: {} } }] } }] }), event({ candidates: [{ finishReason: 'STOP' }] })],
    ['openai', event({ type: 'response.output_item.done', item: { ...fn, type: 'function_call', call_id: 'a' } }), event({ type: 'response.completed' })],
  ] as const

  it.each(replies)('%s withholds tools when a later event is malformed or the end is missing', async (provider, tool, end) => {
    for (const tail of ['', 'data: {"secret":"private-test-text"\n\n' + end, 'data: null\n\n' + end]) {
      const llm = endpoint(provider, async () => new Response(tool + tail))
      const events: LlmStreamEvent[] = []
      await expect((async () => {
        for await (const part of llm.stream(ask(provider))) events.push(part)
      })()).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining('private-test-text') })
      expect(events.every(part => part.type === 'tool-input-delta')).toBe(true)
    }
  })

  it('reconciles a missing Responses suffix once, but never silently acknowledges a wrong amount', async () => {
    const suffix = event({ type: 'response.output_text.done', text: 'Total 120 USD' }) + event({ type: 'response.completed' })
    for (const delta of ['Total ', 'Total 120 USD', 'Total USD']) {
      const llm = endpoint('openai', async () => new Response(event({ type: 'response.output_text.delta', delta }) + suffix))
      const reply = llm.complete(ask('openai'))
      if (delta === 'Total USD') await expect(reply).rejects.toMatchObject({ status: 502 })
      else await expect(reply).resolves.toMatchObject({ text: 'Total 120 USD' })
    }
  })

  it('uses the streamed arguments when a Responses gateway omits them in the closing item', async () => {
    const item = { type: 'function_call', call_id: 'id', name: 'lookup' }
    const llm = endpoint('openai', async () => new Response(
      event({ type: 'response.output_item.added', item }) +
      event({ type: 'response.function_call_arguments.delta', delta: '{"price":120}' }) +
      event({ type: 'response.output_item.done', item }) + event({ type: 'response.completed' }),
    ))
    expect((await llm.complete(ask('openai'))).toolCalls).toEqual([{ id: 'id', name: 'lookup', arguments: { price: 120 } }])
  })

  it('rejects damaged content even if the JSON itself is valid', async () => {
    const llm = endpoint('deepseek', async () => new Response(say('Total ') + event({ choices: [{ delta: { content: 120 } }] }) + say(' USD') + done))
    await expect(llm.complete(ask('deepseek'))).rejects.toMatchObject({ status: 502 })
  })

  it('never returns the same call ID twice in one answer', async () => {
    const calls = [0, 1].map(index => ({ id: 'same', index, function: fn }))
    const llm = endpoint('deepseek', async () => new Response(event({ choices: [{ delta: { tool_calls: calls } }] }) + done))
    await expect(llm.complete(ask('deepseek'))).rejects.toMatchObject({ status: 502 })
  })

  it('does not silently lose a tool that never finished', async () => {
    const added = event({ type: 'response.output_item.added', item: { type: 'function_call', call_id: 'x', name: 'lookup' } })
    const llm = endpoint('openai', async () => new Response(added + event({ type: 'response.completed' })))
    await expect(llm.complete(ask('openai'))).rejects.toMatchObject({ status: 502 })
  })
})

describe('Dropped model connections', () => {
  it('recovers once on an empty connection after headers and before the first byte', async () => {
    let count = 0
    const llm = endpoint('deepseek', async () => ++count === 1
      ? new Response(new ReadableStream({ start(controller) { controller.error(new Error('terminated')) } }))
      : new Response(say('Hello') + done))
    await expect(llm.complete(ask('deepseek'))).resolves.toMatchObject({ text: 'Hello' })
    expect(count).toBe(2)
  })

  it('rechecks the current destination before reconnecting', async () => {
    let count = 0
    const llm = endpoint('deepseek', async () => {
      count++
      llm.invalidateRoutes()
      return new Response('')
    })
    await expect(llm.complete(ask('deepseek'))).rejects.toMatchObject({ code: 'MODEL_PRIVACY_BLOCKED', beforeTransport: false })
    expect(count).toBe(1)
  })

  it.each([{ maxRetries: 0 }, { maxBilledOutputTokens: 25 }])('respects no retries and spending holds (%j)', async limits => {
    let count = 0
    const llm = endpoint('deepseek', async () => { count++; return new Response('') })
    await expect(llm.complete({ ...ask('deepseek'), ...limits })).rejects.toMatchObject({ status: 502 })
    expect(count).toBe(1)
  })

  it('does not retry endlessly on empty bodies or replay after partial output', async () => {
    for (const [body, expected] of [['', 2], [say('partial'), 1], [say('cost ') + 'data: {broken\n\n' + say(' dollars') + done, 1]] as const) {
      let count = 0
      const llm = endpoint('deepseek', async () => { count++; return new Response(body) })
      await expect(llm.complete(ask('deepseek'))).rejects.toMatchObject({ status: 502 })
      expect(count).toBe(expected)
    }
  })
})
