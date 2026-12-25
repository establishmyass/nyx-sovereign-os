import { afterEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxKernel } from '@nyx-os/kernel'
import { NyxLlmService, type LlmMessage } from '../src/index.ts'
import { startDeepSeekStandin, type DeepSeekStandin, type StandinReply } from './support/deepseek-standin.ts'

const TOOLS = [{ name: 'lookup', description: 'Look something up', inputSchema: { type: 'object', properties: {} } }]

describe('DeepSeek through the OpenAI-compatible driver', () => {
  let standin: DeepSeekStandin | undefined
  let kernel: NyxKernel | undefined

  afterEach(async () => {
    await kernel?.shutdown()
    await standin?.close()
    kernel = undefined
    standin = undefined
  })

  async function boot(replies: readonly StandinReply[], env: Record<string, string> = {}): Promise<NyxLlmService> {
    standin = await startDeepSeekStandin({ replies })
    kernel = new NyxKernel()
    kernel.provide('vault', new CredentialsVault({
      homeDir: '/tmp/nyx-llm-deepseek-test',
      masterKey: 'test',
      env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: standin.baseUrl, ...env },
    }))
    return kernel.mount(new NyxLlmService())
  }

  it('returns the reasoning of earlier turns, which DeepSeek requires once tools are present', async () => {
    const llm = await boot([
      { reasoning: 'I should look it up.', toolCalls: [{ id: 'c1', name: 'lookup', arguments: { q: 'x' } }] },
      { reasoning: 'Now I know.', content: 'It is 42.' },
      { content: 'You are welcome.' },
    ])
    const history: LlmMessage[] = [{ role: 'user', content: 'What is x?' }]
    const first = await llm.complete({ route: 'deepseek/deepseek-flash', messages: history, tools: TOOLS })
    expect(first.thinking).toBe('I should look it up.')
    expect(first.toolCalls).toEqual([{ id: 'c1', name: 'lookup', arguments: { q: 'x' } }])

    history.push(
      { role: 'assistant', content: first.text, thinking: first.thinking, toolCalls: first.toolCalls },
      { role: 'tool', toolCallId: 'c1', toolName: 'lookup', content: '42' },
    )
    const second = await llm.complete({ route: 'deepseek/deepseek-flash', messages: history, tools: TOOLS })
    expect(second.text).toBe('It is 42.')

    // An answer that carried no reasoning still needs the field.
    history.push({ role: 'assistant', content: second.text }, { role: 'user', content: 'Thanks' })
    const third = await llm.complete({ route: 'deepseek/deepseek-flash', messages: history, tools: TOOLS })
    expect(third.text).toBe('You are welcome.')
    expect(standin?.refusals).toEqual([])
    expect(standin?.requests[2]?.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual(['I should look it up.', ''])
  })

  it('does not send reasoning to other OpenAI-compatible providers', async () => {
    const { formatOpenAiMessages } = await import('../src/drivers/openai.ts')
    const out = formatOpenAiMessages([{ role: 'assistant', content: 'hi', thinking: 'private' }])
    expect(out).toEqual([{ role: 'assistant', content: 'hi' }])
  })

  it('flags tool arguments that arrive incomplete instead of calling the tool with nothing', async () => {
    const llm = await boot([{ toolCalls: [{ id: 'c1', name: 'lookup', arguments: '{"path":"/tmp/a' }], finishReason: 'length' }])
    const out = await llm.complete({ route: 'deepseek/deepseek-flash', messages: [{ role: 'user', content: 'go' }], tools: TOOLS })
    expect(out.toolCalls[0]?.arguments).toEqual({})
    expect(out.toolCalls[0]?.argumentsError).toContain('not a complete JSON object')
  })

  it('reports a stream that breaks off instead of passing half an answer as a whole one', async () => {
    const llm = await boot([{ content: 'one two three four five six seven eight nine ten', chunkSize: 4, dropAfterChunks: 4 }])
    await expect(llm.complete({ route: 'deepseek/deepseek-flash', messages: [{ role: 'user', content: 'count' }] })).rejects.toThrow()
  })

  it('retries a server error and shows a balance error as it is', async () => {
    const llm = await boot([{ status: 500 }, { content: 'back' }, { status: 402, errorMessage: 'Insufficient Balance' }])
    const ok = await llm.complete({ route: 'deepseek/deepseek-flash', messages: [{ role: 'user', content: 'hi' }] })
    expect(ok.text).toBe('back')
    await expect(llm.complete({ route: 'deepseek/deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(/402.*Insufficient Balance/)
  })

  it('thinks with API keys only, and never takes the token of a personal plan', async () => {
    const llm = await boot([], { ANTHROPIC_OAUTH_TOKEN: 'plan-token', COPILOT_GITHUB_TOKEN: 'copilot', GITHUB_COPILOT_TOKEN: 'copilot', XAI_OAUTH_TOKEN: 'plan', OPENAI_OAUTH_TOKEN: 'plan', OPENAI_API_KEY: 'api-key' })
    for (const provider of ['anthropic', 'xai', 'github-copilot', 'google']) expect(llm.isProviderConfigured(provider), provider).toBe(false)
    expect(JSON.stringify(await llm.resolveEndpoint('anthropic/claude-opus-5-5'))).not.toContain('plan-token')
    expect(await llm.resolveEndpoint('openai/gpt-6.2-sol')).toMatchObject({ apiKey: 'api-key' })
    expect(await llm.missingKey('anthropic/claude-opus-5-5')).toBeDefined()
    expect(llm.isProviderConfigured('deepseek')).toBe(true)
  })
})
