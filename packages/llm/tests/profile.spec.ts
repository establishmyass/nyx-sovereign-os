import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { NyxLlmService, countText, profileOf } from '../src/index.ts'

describe('how a model reads', () => {
  it('gives a large model more of the conversation than a small one, and none as much as it could take', () => {
    expect(profileOf('claude-opus-5-6', 1_000_000)).toMatchObject({ window: 1_000_000, history: 150_000, cache: 'marked', readsItsThinking: false })
    expect(profileOf('gemini-4-neon', 1_048_576)).toMatchObject({ history: 150_000, cache: 'by-itself' })
    expect(profileOf('deepseek-flash', 1_048_576)).toMatchObject({ history: 100_000, readsItsThinking: true })
    expect(profileOf('gpt-oss-20b', 32_768).history).toBe(16_384)
    expect(profileOf('something-new', 128_000)).toMatchObject({ history: 64_000, readsItsThinking: true, cache: 'by-itself' })
  })

  it('counts by the script and by the model', () => {
    expect(countText('a'.repeat(360))).toBe(100)
    expect(countText('你好'.repeat(50))).toBe(100)
    expect(countText('a'.repeat(100), profileOf('claude-opus-5-6', 1_000_000))).toBe(40)
    expect(countText('你好', profileOf('claude-opus-5-6', 1_000_000))).toBe(3)
  })

  it('takes a model that nobody knows for a small one when it stands at an address of the owner\'s own', () => {
    const llm = new NyxLlmService()
    const custom = { id: 'home', name: 'Home', protocol: 'openai' as const, baseUrl: 'http://127.0.0.1:1/v1', models: [], updatedAt: 0 }
    expect(llm.profile('home/tiny').window).toBe(128_000)
    llm.upsertCustomProvider(custom)
    expect(llm.profile('home/tiny').window).toBe(32_768)
    expect(llm.profile('home/claude-opus-5-6').window).toBe(1_000_000)
    // What the address says itself counts before every guess.
    llm.knowModels('home', [{ id: 'tiny', contextWindow: 200_000 }], 0)
    expect(llm.profile('home/tiny')).toMatchObject({ window: 200_000, history: 100_000 })
  })

  it('asks a relay to remember the conversation for a model that does so only when asked', async () => {
    const bodies: Record<string, unknown>[] = []
    const server = createServer((req, res) => {
      const chunks: Uint8Array[] = []
      req.on('data', (chunk: Uint8Array) => { chunks.push(chunk) })
      req.on('end', () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>)
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const llm = new NyxLlmService()
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    for (const provider of ['openrouter', 'groq']) llm.setDynamicEndpointResolver(provider, model => ({ provider, model, baseUrl, apiKey: 'k' }))
    const messages = [{ role: 'user' as const, content: 'Hello' }]
    for (const route of ['openrouter/anthropic/claude-opus-5.6', 'openrouter/deepseek/deepseek-flash', 'groq/claude-like']) await llm.complete({ route, messages })
    server.close()
    expect(bodies.map(body => body.cache_control)).toEqual([{ type: 'ephemeral' }, undefined, undefined])
  })
})
