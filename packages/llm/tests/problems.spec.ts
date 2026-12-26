import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { LlmHttpError, NyxLlmService, buildAnthropicPayload, explainLlmProblem } from '../src/index.ts'

const kindOf = (provider: string, status: number, body: string): string | undefined => explainLlmProblem(new LlmHttpError(provider, 'a-model', status, body))?.kind

describe('what went wrong with a model', () => {
  const servers: Server[] = []
  afterEach(() => { for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() } })

  async function serve(answer: (response: ServerResponse) => void): Promise<string> {
    const server = createServer((request, response) => { request.resume(); request.on('end', () => { answer(response) }) })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const llmAt = (provider: string, baseUrl: string): NyxLlmService => {
    const llm = new NyxLlmService()
    llm.setDynamicEndpointResolver(provider, model => ({ provider, model, baseUrl, apiKey: 'a-key' }))
    return llm
  }
  const sse = (response: ServerResponse, ...lines: string[]): void => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const line of lines) response.write(`data: ${line}\n\n`)
  }

  it('reads the providers\' own ways to say it', () => {
    // Each of these is how that provider documents it.
    expect(kindOf('deepseek', 401, '{"error":{"message":"Authentication Fails (no such user)","type":"authentication_error"}}')).toBe('refused-key')
    expect(kindOf('google', 400, '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}')).toBe('refused-key')
    expect(kindOf('xai', 400, '{"code":"Client specified an invalid argument","error":"Incorrect API key provided: xa***zz."}')).toBe('refused-key')
    expect(kindOf('deepseek', 402, '{"error":{"message":"Insufficient Balance"}}')).toBe('no-credit')
    expect(kindOf('openai', 429, '{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota"}}')).toBe('no-credit')
    expect(kindOf('anthropic', 400, '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}')).toBe('no-credit')
    expect(kindOf('google', 429, '{"error":{"message":"You exceeded your current quota, please check your plan and billing details."}}')).toBe('busy')
    expect(kindOf('openai', 429, '{"error":{"message":"Rate limit reached for requests"}}')).toBe('busy')
    expect(kindOf('anthropic', 529, '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')).toBe('down')
    expect(kindOf('openai', 404, '{"error":{"message":"The model `gpt-9` does not exist or you do not have access to it."}}')).toBe('no-model')
    expect(kindOf('deepseek', 400, '{"error":{"message":"Model Not Exist"}}')).toBe('no-model')
    expect(kindOf('openai', 403, '{"error":{"message":"Country, region, or territory not supported"}}')).toBe('not-allowed')
    expect(kindOf('anthropic', 400, '{"type":"error","error":{"type":"invalid_request_error","message":"This model requires 30-day data retention."}}')).toBe('not-allowed')
    expect(kindOf('openai', 307, 'moved to https://elsewhere.test')).toBe('moved')
    expect(explainLlmProblem(new Error('Something else'))).toBeUndefined()
  })

  it('says each problem in words, without the provider\'s code', () => {
    for (const status of [0, 401, 402, 408, 429, 500, 503]) {
      const words = explainLlmProblem(new LlmHttpError('deepseek', 'deepseek-flash', status, '{"error":{"message":"x"}}'))?.words ?? ''
      expect(words).toContain('DeepSeek')
      expect(words).not.toMatch(/HTTP|\d{3}|[{}]/)
    }
    expect(explainLlmProblem(new LlmHttpError('openai', 'm', 403, '{"error":{"message":"Country not supported"}}'))?.words).toContain('It says: Country not supported')
  })

  it('stops waiting for a provider that says nothing', async () => {
    const quiet = await serve(() => undefined)
    expect(await llmAt('deepseek', quiet).tryRoute('deepseek/deepseek-flash', { patienceMs: 150 })).toMatchObject({ works: false, problem: { kind: 'silent' } })
    // It began, and then fell silent.
    const stuck = await serve((response) => { sse(response, '{"choices":[{"delta":{"content":"Hel"}}]}') })
    expect(await llmAt('deepseek', stuck).tryRoute('deepseek/deepseek-flash', { patienceMs: 150 })).toMatchObject({ works: false, problem: { kind: 'silent' } })
    // One that shows signs of life may think for longer than that.
    const thinking = await serve((response) => {
      sse(response)
      let count = 0
      const timer = setInterval(() => {
        count += 1
        if (count < 6) { response.write(': keep-alive\n\n'); return }
        clearInterval(timer)
        response.end('data: {"choices":[{"delta":{"content":"Ready."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      }, 60)
    })
    expect(await llmAt('deepseek', thinking).tryRoute('deepseek/deepseek-flash', { patienceMs: 150 })).toMatchObject({ works: true, text: 'Ready.' })
  })

  it('tells a provider that can\'t be reached from one that breaks off', async () => {
    expect(await llmAt('deepseek', 'http://127.0.0.1:1').tryRoute('deepseek/deepseek-flash')).toMatchObject({ works: false, problem: { kind: 'unreachable' } })
    const broken = await serve((response) => { sse(response, '{"choices":[{"delta":{"content":"Hel"}}]}'); setTimeout(() => { response.destroy() }, 20) })
    expect(await llmAt('deepseek', broken).tryRoute('deepseek/deepseek-flash')).toMatchObject({ works: false, problem: { kind: 'cut-off' } })
    const half = await serve((response) => { sse(response, '{"type":"message_start","message":{}}', '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}'); response.end() })
    expect(await llmAt('anthropic', half).tryRoute('anthropic/claude-sonnet-5-5')).toMatchObject({ works: false, problem: { kind: 'cut-off' } })
  })

  it('believes a provider that fails after a good start', async () => {
    const overloaded = await serve((response) => { sse(response, '{"type":"message_start","message":{}}', '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'); response.end() })
    expect(await llmAt('anthropic', overloaded).tryRoute('anthropic/claude-sonnet-5-5')).toMatchObject({ works: false, problem: { kind: 'down' } })
    const relay = await serve((response) => { sse(response, '{"error":{"code":402,"message":"Insufficient credits"}}'); response.end() })
    expect(await llmAt('openrouter', relay).tryRoute('openrouter/a/b')).toMatchObject({ works: false, problem: { kind: 'no-credit' } })
    const empty = await serve((response) => { sse(response, '{"choices":[{"delta":{"content":""},"finish_reason":"stop"}]}', '[DONE]'); response.end() })
    expect(await llmAt('deepseek', empty).tryRoute('deepseek/deepseek-flash')).toMatchObject({ works: false, problem: { kind: 'empty' } })
  })

  it('gives models that think first the room and the setting for it', () => {
    const endpoint = { provider: 'anthropic', model: 'claude-sonnet-5-5', baseUrl: 'https://api.anthropic.com' }
    const messages = [{ role: 'user' as const, content: 'Hi' }]
    expect(buildAnthropicPayload(endpoint, { route: 'r', messages })).toMatchObject({ max_tokens: 32_000 })
    expect(buildAnthropicPayload(endpoint, { route: 'r', messages })).not.toHaveProperty('output_config')
    expect(buildAnthropicPayload(endpoint, { route: 'r', messages, purpose: 'auxiliary', maxTokens: 700 })).toMatchObject({ max_tokens: 8700, output_config: { effort: 'low' } })
    expect(buildAnthropicPayload({ ...endpoint, model: 'claude-haiku-4-5' }, { route: 'r', messages, reasoningEffort: 'high' })).not.toHaveProperty('output_config')
  })
})
