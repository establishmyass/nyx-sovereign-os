import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { NyxKernel } from '@nyx-os/kernel'
import { NyxLlmService } from '../src/index.ts'

function startMockServer(handler: (url: string, body: string, auth: string) => { status: number; body: string }): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array))
      const out = handler(req.url ?? '/', Buffer.concat(chunks).toString('utf8'), String(req.headers.authorization ?? req.headers['x-api-key'] ?? ''))
      res.writeHead(out.status, { 'content-type': out.status === 200 ? 'text/event-stream' : 'application/json' })
      res.end(out.body)
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` })
    })
  })
}

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { s.close(() => r()) })))
})

describe('@nyx-os/llm', () => {
  it('streams Anthropic text, thinking, and tool calls natively', async () => {
    const mock = await startMockServer(() => ({
      status: 200,
      body: [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":4}}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm "}}',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi Nyx"}}',
        'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"ping"}}',
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"x\\":7}"}}',
        'data: {"type":"content_block_stop","index":2}',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}',
        '',
      ].join('\n\n'),
    }))
    servers.push(mock.server)

    const llm = new NyxLlmService()
    llm.setDynamicEndpointResolver('anthropic', model => ({
      provider: 'anthropic',
      model,
      baseUrl: mock.baseUrl,
      oauthToken: 'oauth-tok',
    }))
    const out = await llm.complete({
      route: 'anthropic/claude-opus-5-5',
      messages: [{ role: 'user', content: 'hello' }],
    })
    expect(out.thinking).toBe('hmm ')
    expect(out.text).toBe('Hi Nyx')
    expect(out.toolCalls).toEqual([{ id: 'tu_1', name: 'ping', arguments: { x: 7 } }])
    expect(out.usage).toEqual({ inputTokens: 12, outputTokens: 9, cacheReadTokens: 4 })
  })

  it('streams Gemini SSE responses and functionCall parts', async () => {
    const mock = await startMockServer(() => ({
      status: 200,
      body: [
        'data: {"candidates":[{"content":{"parts":[{"text":"Ready!"},{"functionCall":{"name":"scan","args":{"host":"vps"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":8}}',
        '',
      ].join('\n\n'),
    }))
    servers.push(mock.server)

    const llm = new NyxLlmService()
    llm.setDynamicEndpointResolver('google', model => ({
      provider: 'google',
      model,
      baseUrl: mock.baseUrl,
      apiKey: 'gem-key',
    }))
    const out = await llm.complete({
      route: 'google/gemini-4-carbon',
      messages: [{ role: 'user', content: 'scan' }],
    })
    expect(out.text).toBe('Ready!')
    expect(out.toolCalls[0]?.name).toBe('scan')
    expect(out.toolCalls[0]?.arguments).toEqual({ host: 'vps' })
    expect(out.usage.outputTokens).toBe(8)
  })

  it('auto-fails over from primary 429 to fallback OpenAI/DeepSeek route before first token', async () => {
    const failing = await startMockServer(() => ({ status: 429, body: '{"error":"rate limited"}' }))
    const healthy = await startMockServer(() => ({
      status: 200,
      body: [
        'data: {"choices":[{"delta":{"reasoning_content":"think","content":"Fallback OK"}}]}',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"prompt_tokens":3,"completion_tokens":4}}',
        'data: [DONE]',
        '',
      ].join('\n\n'),
    }))
    servers.push(failing.server, healthy.server)

    const kernel = new NyxKernel()
    const llm = new NyxLlmService()
    await kernel.mount(llm)
    llm.setDynamicEndpointResolver('xai', model => ({ provider: 'xai', model, baseUrl: failing.baseUrl, apiKey: 'k1' }))
    llm.setDynamicEndpointResolver('deepseek', model => ({ provider: 'deepseek', model, baseUrl: healthy.baseUrl, apiKey: 'k2' }))

    const out = await llm.complete({
      route: 'xai/grok-4.7',
      fallbackRoute: 'deepseek/deepseek-flash',
      messages: [{ role: 'user', content: 'news' }],
    })
    expect(out.text).toBe('Fallback OK')
    expect(out.thinking).toBe('think')
    expect(out.routeUsed).toBe('deepseek/deepseek-flash')
  })

  it('formats multimodal image/audio/document attachments across Anthropic, Gemini, and OpenAI and supports STT/TTS hooks', async () => {
    const { formatAnthropicMessages } = await import('../src/drivers/anthropic.ts')
    const { formatGeminiContents } = await import('../src/drivers/gemini.ts')
    const { formatOpenAiMessages } = await import('../src/drivers/openai.ts')

    const msgs = [
      {
        role: 'user' as const,
        content: 'Inspect this screenshot',
        attachments: [
          { kind: 'image' as const, mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' },
          { kind: 'document' as const, mimeType: 'application/pdf', dataBase64: 'JVBERi0x', filename: 'spec.pdf' },
        ],
      },
      {
        role: 'tool' as const,
        toolCallId: 'tc_1',
        toolName: 'browser_cdp',
        content: '{"ok":true}',
        attachments: [{ kind: 'image' as const, mimeType: 'image/png', dataBase64: 'AAABBB' }],
      },
    ]

    const anth = formatAnthropicMessages(msgs)
    expect(Array.isArray(anth[0]?.content)).toBe(true)
    const anthUserBlocks = anth[0]?.content as { type: string }[]
    expect(anthUserBlocks.some(b => b.type === 'image')).toBe(true)
    expect(anthUserBlocks.some(b => b.type === 'document')).toBe(true)

    const gem = formatGeminiContents(msgs)
    const gemParts = gem[0]?.parts as { inlineData?: { mimeType: string } }[]
    expect(gemParts.some(p => p.inlineData?.mimeType === 'image/png')).toBe(true)

    const oai = formatOpenAiMessages(msgs)
    expect(oai.length).toBe(3) // user + tool + follow-up visual frame user message
    const oaiVisual = oai[2]?.content as { type: string }[]
    expect(oaiVisual.some(p => p.type === 'image_url')).toBe(true)

    const llm = new NyxLlmService()
    llm.setAudioTranscriber(async input => ({ text: `decoded:${input.mimeType}`, provider: 'mock-stt' }))
    llm.setSpeechSynthesizer(async input => ({ mimeType: 'audio/mpeg', dataBase64: Buffer.from(input.text).toString('base64'), provider: 'mock-tts' }))

    const stt = await llm.transcribeAudio({ dataBase64: 'AAAA', mimeType: 'audio/ogg' })
    expect(stt).toEqual({ text: 'decoded:audio/ogg', provider: 'mock-stt' })
    const tts = await llm.synthesizeSpeech({ text: 'Hello Nyx' })
    expect(tts.provider).toBe('mock-tts')
    expect(Buffer.from(tts.dataBase64, 'base64').toString('utf8')).toBe('Hello Nyx')
  })

  it('attaches Anthropic ephemeral cache_control headers and retries transient 503 while honoring AbortSignal', async () => {
    const { buildAnthropicPayload, fetchWithRetry } = await import('../src/index.ts')
    const endpoint = { provider: 'anthropic', model: 'claude-opus-5-5', baseUrl: 'https://api.anthropic.com' }
    const cached = buildAnthropicPayload(endpoint, {
      route: 'anthropic/claude-opus-5-5',
      systemPrompt: 'Core persona instructions',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { name: 't1', description: 'first', inputSchema: { type: 'object', properties: {} } },
        { name: 't2', description: 'second', inputSchema: { type: 'object', properties: {} } },
      ],
    })
    const sysBlocks = cached.system as { cache_control?: { type: string } }[]
    const toolList = cached.tools as { cache_control?: { type: string } }[]
    expect(sysBlocks[0]?.cache_control).toEqual({ type: 'ephemeral' })
    expect(toolList[0]?.cache_control).toBeUndefined()
    expect(toolList[1]?.cache_control).toEqual({ type: 'ephemeral' })

    const uncached = buildAnthropicPayload(endpoint, {
      route: 'anthropic/claude-opus-5-5',
      systemPrompt: 'Plain system',
      enablePromptCaching: false,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(uncached.system).toBe('Plain system')

    let attempts = 0
    const recovered = await fetchWithRetry('https://example.test/llm', { method: 'POST' }, {
      baseDelayMs: 10,
      maxRetries: 2,
      fetchFn: async () => {
        attempts += 1
        if (attempts === 1) return new Response('transient', { status: 503 })
        return new Response('ok', { status: 200 })
      },
    })
    expect(recovered.status).toBe(200)
    expect(attempts).toBe(2)

    const ac = new AbortController()
    ac.abort(new Error('HardStop'))
    let abortedCalls = 0
    await expect(fetchWithRetry('https://example.test/llm', { method: 'POST' }, {
      baseDelayMs: 10,
      signal: ac.signal,
      fetchFn: async () => { abortedCalls += 1; return new Response('err', { status: 503 }) },
    })).rejects.toThrow(/HardStop/)
    expect(abortedCalls).toBe(0)
  })

  it('sanitizes Gemini schemas, merges parallel tool turns, defers OpenAI visual frames, and adapts 400 model aliases', async () => {
    const { sanitizeGeminiSchema } = await import('../src/index.ts')
    const { formatAnthropicMessages } = await import('../src/drivers/anthropic.ts')
    const { formatGeminiContents } = await import('../src/drivers/gemini.ts')
    const { formatOpenAiMessages } = await import('../src/drivers/openai.ts')

    expect(sanitizeGeminiSchema({ type: 'object', additionalProperties: false, properties: {} })).toBeUndefined()
    const clean = sanitizeGeminiSchema({
      type: 'object',
      additionalProperties: false,
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: {
        nested: { type: 'object', additionalProperties: false, default: {}, properties: { a: { type: 'string' } } },
      },
    })
    expect(clean?.additionalProperties).toBeUndefined()
    expect((clean?.properties as { nested: Record<string, unknown> })?.nested.additionalProperties).toBeUndefined()

    const parallelMsgs = [
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: [
          { id: 'c1', name: 't1', arguments: {} },
          { id: 'c2', name: 't2', arguments: {} },
        ],
      },
      {
        role: 'tool' as const,
        toolCallId: 'c1',
        toolName: 't1',
        content: 'r1',
        attachments: [{ kind: 'image' as const, mimeType: 'image/png', dataBase64: 'AAA' }],
      },
      { role: 'tool' as const, toolCallId: 'c2', toolName: 't2', content: 'r2' },
    ]
    const anth = formatAnthropicMessages(parallelMsgs)
    expect(anth).toHaveLength(2)
    expect((anth[1]?.content as unknown[])).toHaveLength(2)

    const gem = formatGeminiContents(parallelMsgs)
    expect(gem).toHaveLength(2)
    expect((gem[1]?.parts as unknown[])).toHaveLength(3) // fnResp1 + image + fnResp2

    const oai = formatOpenAiMessages(parallelMsgs)
    expect(oai).toHaveLength(4) // assistant, tool1, tool2, user(visual)
    expect(oai[1]?.role).toBe('tool')
    expect(oai[2]?.role).toBe('tool')
    expect(oai[3]?.role).toBe('user')

    // Transparent live model alias adaptation (deepseek-flash 400 -> deepseek-chat 200)
    const seenModels: string[] = []
    const mock = await startMockServer((_url, body) => {
      const parsed = JSON.parse(body) as { model?: string }
      seenModels.push(parsed.model ?? '')
      if (parsed.model === 'deepseek-flash') {
        return { status: 400, body: '{"error":{"message":"Model Not Exist"}}' }
      }
      return {
        status: 200,
        body: [
          'data: {"choices":[{"delta":{"content":"Aliased OK"}}]}',
          'data: {"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"prompt_tokens":2,"completion_tokens":3}}',
          'data: [DONE]',
          '',
        ].join('\n\n'),
      }
    })
    servers.push(mock.server)

    const llm = new NyxLlmService()
    llm.setDynamicEndpointResolver('deepseek', model => ({
      provider: 'deepseek',
      model,
      baseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'mock-ds-key',
    }))
    const first = await llm.complete({
      route: 'deepseek/deepseek-flash',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(first.text).toBe('Aliased OK')
    expect(first.routeUsed).toBe('deepseek/deepseek-chat')
    expect(seenModels).toEqual(['deepseek-flash', 'deepseek-chat'])

    const second = await llm.complete({
      route: 'deepseek/deepseek-flash',
      messages: [{ role: 'user', content: 'hi again' }],
    })
    expect(second.routeUsed).toBe('deepseek/deepseek-chat')
    expect(seenModels).toEqual(['deepseek-flash', 'deepseek-chat', 'deepseek-chat'])
  })

  it('exposes 29 Magpie-aligned presets, guards keyOptional local ports, discovers live /models, and decodes Zhipu 200 refusals', async () => {
    const { PROVIDER_PRESETS, findProviderPreset } = await import('../src/index.ts')
    expect(PROVIDER_PRESETS.length).toBe(29)
    expect(findProviderPreset('magpie')?.baseUrl).toBe('http://127.0.0.1:3425/v1')
    expect(findProviderPreset('zai')?.apiKeyEnvs).toContain('ZAI_API_KEY')
    expect(findProviderPreset('volcengine-coding')?.supportsLiveModels).toBe(false)

    const llm = new NyxLlmService()
    const origOllama = process.env.OLLAMA_BASE_URL
    const origMagpieKey = process.env.MAGPIE_API_KEY
    const origMagpieUrl = process.env.MAGPIE_BASE_URL
    delete process.env.OLLAMA_BASE_URL
    delete process.env.MAGPIE_API_KEY
    delete process.env.MAGPIE_BASE_URL
    try {
      expect(llm.isProviderConfigured('ollama')).toBe(false)
      expect(llm.isProviderConfigured('magpie')).toBe(false)
    } finally {
      if (origOllama !== undefined) process.env.OLLAMA_BASE_URL = origOllama
      if (origMagpieKey !== undefined) process.env.MAGPIE_API_KEY = origMagpieKey
      if (origMagpieUrl !== undefined) process.env.MAGPIE_BASE_URL = origMagpieUrl
    }

    // Live /models discovery
    llm.setDynamicEndpointResolver('deepseek', model => ({
      provider: 'deepseek',
      model,
      baseUrl: 'https://mock.deepseek.test/v1',
      apiKey: 'sk-test',
    }))
    const discovered = await llm.discoverProviderModels('deepseek', {
      force: true,
      fetchFn: async () => new Response(JSON.stringify({
        data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    expect(discovered.source).toBe('live')
    expect(discovered.models.map(item => item.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])

    // Zhipu HTTP-200 refusal envelope decoded as HTTP 401
    const zhipuMock = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 1001, msg: '身份验证失败', success: false }))
    })
    await new Promise<void>(resolve => zhipuMock.listen(0, '127.0.0.1', () => resolve()))
    servers.push(zhipuMock)
    const addr = zhipuMock.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    llm.setDynamicEndpointResolver('zai', model => ({
      provider: 'zai',
      model,
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'bad-key',
    }))
    await expect(llm.complete({
      route: 'zai/glm-5.4',
      messages: [{ role: 'user', content: 'hi' }],
    })).rejects.toThrow(/HTTP 401/)
  })

  it('supports RFC 7636 PKCE S256, Copilot Device Flow, and automatic refresh_token rotation in Vault', async () => {
    const { createHash } = await import('node:crypto')
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { CredentialsVault } = await import('@nyx-os/kernel')
    const { OAuthSubscriptionBridge, generatePkcePair } = await import('../src/index.ts')

    const pkce = generatePkcePair()
    const expectedChallenge = createHash('sha256').update(pkce.codeVerifier).digest('base64')
      .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    expect(pkce.codeChallenge).toBe(expectedChallenge)

    const dir = mkdtempSync(join(tmpdir(), 'nyx-oauth-test-'))
    try {
      const vault = new CredentialsVault({ homeDir: dir, masterKey: 'oauth-master-test' })
      const bridge = new OAuthSubscriptionBridge()

      const devStart = await bridge.startCopilotDeviceFlow(async () => new Response(JSON.stringify({
        device_code: 'dc_123',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      }), { status: 200 }))
      expect(devStart.userCode).toBe('ABCD-1234')

      const devPoll = await bridge.pollCopilotDeviceFlow(devStart.flowId, vault, async (input) => {
        const u = String(input)
        if (u.includes('login/oauth/access_token')) {
          return new Response(JSON.stringify({ access_token: 'gho_mock_tok' }), { status: 200 })
        }
        return new Response(JSON.stringify({ token: 'cp_sess_tok', expires_at: Math.floor(Date.now() / 1000) + 1800 }), { status: 200 })
      })
      expect(devPoll.status).toBe('authorized')
      expect(vault.resolve('GITHUB_COPILOT_TOKEN')).toBe('cp_sess_tok')

      const pkceStart = bridge.startPkceFlow({
        providerId: 'openai',
        clientId: 'cid_test',
        redirectUri: 'https://nyx.test/api/oauth/callback',
      })
      expect(pkceStart.authorizeUrl).toContain('code_challenge_method=S256')
      const pkceDone = await bridge.completePkceFlow({ state: pkceStart.state, code: 'auth_code_99' }, vault, async () =>
        new Response(JSON.stringify({
          access_token: 'oai_access_v1',
          refresh_token: 'oai_refresh_v1',
          expires_in: 3600,
        }), { status: 200 }),
      )
      expect(pkceDone.autoRefresh).toBe(true)
      expect(vault.resolve('OPENAI_OAUTH_TOKEN')).toBe('oai_access_v1')

      // Force expiry in stored meta and confirm ensureFreshToken rotates cleanly.
      const metaKey = 'NYX_OAUTH_META_OPENAI'
      const rawMeta = JSON.parse(vault.resolve(metaKey)!) as Record<string, unknown>
      rawMeta.expiresAt = Date.now() - 10_000
      vault.setSecret(metaKey, JSON.stringify(rawMeta))
      const refreshed = await bridge.ensureFreshToken('openai', vault, async () =>
        new Response(JSON.stringify({
          access_token: 'oai_access_v2',
          refresh_token: 'oai_refresh_v2',
          expires_in: 3600,
        }), { status: 200 }),
      )
      expect(refreshed).toBe(true)
      expect(vault.resolve('OPENAI_OAUTH_TOKEN')).toBe('oai_access_v2')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
