import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createNyxOs } from '../src/index.ts'

const tempDirs: string[] = []
let activeOs: Awaited<ReturnType<typeof createNyxOs>> | undefined

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeClaudeExecutable(dir: string, filename = 'claude'): string {
  const script = join(dir, filename)
  writeFileSync(script, `#!/usr/bin/env node
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let turn = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  turn += 1
  const payload = JSON.parse(line)
  const text = (payload.message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\\n')
  const leaked = Boolean(process.env.ANTHROPIC_API_KEY || process.env.NYX_AUTH_TOKEN)
  if (leaked) {
    process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'API KEY LEAKED INTO CLI!' }) + '\\n')
    return
  }
  let reply = 'Ready on Claude Plan (pid=' + process.pid + ', turn=' + turn + ').'
  if (text.includes('CREATE_PROOF_FILE') && !text.includes('[Tool Result: fs_write')) {
    reply = 'Writing file now. <nyx_tool_call>{"name":"fs_write","arguments":{"path":"plan-proof.txt","content":"from-claude-subscription"}}</nyx_tool_call>'
  } else if (text.includes('[Tool Result: fs_write')) {
    reply = 'File written cleanly via subscription CLI (pid=' + process.pid + ', turn=' + turn + ').'
  }
  for (let i = 0; i < reply.length; i += 9) {
    process.stdout.write(JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply.slice(i, i + 9) } },
    }) + '\\n')
  }
  process.stdout.write(JSON.stringify({
    type: 'result',
    is_error: false,
    usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 40 },
  }) + '\\n')
})
`, { mode: 0o755 })
  return script
}

afterEach(async () => {
  if (activeOs !== undefined) {
    await activeOs.shutdown()
    activeOs = undefined
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Subscription CLI plans end-to-end integration', () => {
  it('switches Nyx main chat to claude-plan via Web API, executes native Nyx tools through Sentinel, and bills $0 API cost', async () => {
    const homeDir = makeTempDir('nyx-plan-home-')
    const workspaceRoot = makeTempDir('nyx-plan-ws-')
    const binDir = makeTempDir('nyx-plan-bin-')
    const fakeClaude = makeFakeClaudeExecutable(binDir, 'fake-claude.mjs')

    // Pre-mark Claude as signed in (equivalent to completing `Settings -> Coding agents` sign-in).
    writeFileSync(join(homeDir, 'settings.json'), JSON.stringify({
      codingSignedIn: ['claude'],
      autonomyPreset: 'autonomous',
    }))

    activeOs = await createNyxOs({
      homeDir,
      workspaceRoot,
      port: 0,
      authToken: 'test-token',
      env: {
        NYX_CLAUDE_CLI: fakeClaude,
        ANTHROPIC_API_KEY: 'sk-ant-must-not-reach-cli',
      },
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
    })
    await activeOs.listen()
    const base = activeOs.http.baseUrl
    const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' }

    // 1. claude-plan is auto-registered & visible in /api/nyx and /api/models.
    expect(activeOs.llm.isProviderConfigured('claude-plan')).toBe(true)
    const nyxRes = await fetch(`${base}/api/nyx`, { headers })
    expect(nyxRes.status).toBe(200)
    const nyxData = await nyxRes.json() as { models: { subscriptions: { id: string; configured: boolean; active: boolean }[] } }
    const claudeSub = nyxData.models.subscriptions.find(s => s.id === 'claude-plan')
    expect(claudeSub).toMatchObject({ id: 'claude-plan', configured: true, active: false })

    const modelsRes = await fetch(`${base}/api/models`, { headers })
    const modelsData = await modelsRes.json() as { providers: { id: string; flatRatePlan: boolean; subscriptionAgent: string; configured: boolean }[] }
    expect(modelsData.providers.find(p => p.id === 'claude-plan')).toMatchObject({
      id: 'claude-plan',
      flatRatePlan: true,
      subscriptionAgent: 'claude',
      configured: true,
    })

    // 2. Pin all roles to claude-plan/sonnet via POST /api/models/work (exercises live tryRoute with explicit endpoint!).
    const workRes = await fetch(`${base}/api/models/work`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'all', route: 'claude-plan/sonnet' }),
    })
    expect(workRes.status).toBe(200)
    const workBody = await workRes.json() as { words: string }
    expect(workBody.words).toContain('answers')

    // 3. Run a real multi-step agent chat turn that invokes fs_write through Nyx's native harness!
    const chat = await activeOs.agent.chat({
      sessionId: 'chat-sub-1',
      message: 'Please CREATE_PROOF_FILE now with fs_write.',
    })
    expect(chat.routeUsed).toBe('claude-plan/sonnet')
    expect(chat.steps).toBe(2)
    expect(chat.text).toContain('File written cleanly via subscription CLI')
    expect(chat.text).toContain('turn=2') // Warm CLI process reused between step 1 (tool call) and step 2 (tool result)!
    expect(readFileSync(join(workspaceRoot, 'plan-proof.txt'), 'utf8')).toBe('from-claude-subscription')

    // 4. Flat-rate subscription bills $0.00 in Router daily ledger!
    expect(activeOs.router.dailySummary().totalCostUsd).toBe(0)

    // 5. Removing claude-plan signs out the coding agent and unregisters the driver cleanly.
    const removeRes = await fetch(`${base}/api/models/remove`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'claude-plan' }),
    })
    expect(removeRes.status).toBe(200)
    expect(activeOs.llm.isProviderConfigured('claude-plan')).toBe(false)
    expect(activeOs.coding.isSignedIn('claude')).toBe(false)
  })

  it('auto-detects an already-signed-in local official CLI on PATH + HOME with zero extra configuration', async () => {
    const homeDir = makeTempDir('nyx-local-home-')
    const fakeUserHome = makeTempDir('nyx-user-home-')
    const workspaceRoot = makeTempDir('nyx-local-ws-')
    const binDir = makeTempDir('nyx-local-bin-')
    mkdirSync(join(fakeUserHome, '.claude'), { recursive: true })
    writeFileSync(join(fakeUserHome, '.claude', '.credentials.json'), '{"claudeAiOauth":{}}')
    makeFakeClaudeExecutable(binDir, 'claude')

    activeOs = await createNyxOs({
      homeDir,
      workspaceRoot,
      env: {
        HOME: fakeUserHome,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
      },
      enableTelegramPolling: false,
      watchdogIntervalMs: 0,
      schedulerIntervalMs: 0,
    })

    expect(activeOs.llm.isProviderConfigured('claude-plan')).toBe(true)
    const trial = await activeOs.llm.tryRoute('claude-plan/sonnet')
    expect(trial.works).toBe(true)
    if (trial.works) {
      expect(trial.text).toContain('Ready on Claude Plan')
    }
  })
})
