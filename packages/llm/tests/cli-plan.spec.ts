import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LlmAnswerError,
  LlmHttpError,
  NyxLlmService,
  NyxToolCallStreamParser,
  PLAN_UNSET_ENV,
  createCliPlanDriver,
  explainLlmProblem,
  type CliPlanInvocation,
  type CliPlanProcess,
  type LlmStreamEvent,
} from '../src/index.ts'

const tempDirs: string[] = []

function makeTempScript(filename: string, code: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'nyx-cli-plan-'))
  tempDirs.push(dir)
  const file = join(dir, filename)
  writeFileSync(file, code, { mode: 0o755 })
  return file
}

function makeSubprocessLauncher(
  scriptPath: string,
  extraParentEnv: Readonly<Record<string, string>> = {},
) {
  const invocations: CliPlanInvocation[] = []
  const launch = async (invocation: CliPlanInvocation): Promise<CliPlanProcess> => {
    invocations.push(invocation)
    const childEnv: Record<string, string> = {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      ...extraParentEnv,
    }
    for (const name of invocation.unsetEnv) delete childEnv[name]
    Object.assign(childEnv, invocation.env)
    const child = spawn(process.execPath, [scriptPath, ...invocation.args], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const ended = new Promise<{ readonly code: number; readonly problem?: string }>((resolve) => {
      child.once('error', err => resolve({ code: 1, problem: err.message }))
      child.once('close', (code, signal) => resolve({ code: code ?? 1, ...(signal ? { problem: signal } : {}) }))
    })
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      ended,
      kill(): void {
        if (!child.killed && child.exitCode === null) child.kill('SIGTERM')
      },
    }
  }
  return { launch, invocations }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('NyxToolCallStreamParser', () => {
  it('streams prose cleanly and splits chunk-boundary <nyx_tool_call> tags without raw XML leaks', () => {
    const parser = new NyxToolCallStreamParser(true)
    const input = 'Checking file now. <nyx_tool_call>{"name":"fs_read","arguments":{"path":"a.txt"}}</nyx_tool_call> Done!<nyx_tool_call>```json\n{"name":"shell","arguments":{"cmd":"pwd"}}\n```</nyx_tool_call>'
    const events: LlmStreamEvent[] = []
    // Feed 3 characters at a time so every tag boundary is cut across chunks.
    for (let i = 0; i < input.length; i += 3) {
      events.push(...parser.push(input.slice(i, i + 3)))
    }
    events.push(...parser.flush())

    const text = events.filter(e => e.type === 'text-delta').map(e => e.delta).join('')
    const calls = events.filter(e => e.type === 'tool-call').map(e => e.call)
    expect(text).toBe('Checking file now.  Done!')
    expect(text).not.toContain('<nyx_tool_call>')
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ name: 'fs_read', arguments: { path: 'a.txt' } })
    expect(calls[1]).toMatchObject({ name: 'shell', arguments: { cmd: 'pwd' } })
    expect(parser.emittedToolCalls).toBe(2)
  })

  it('marks malformed tool JSON with argumentsError and ignores tags when tools are disabled', () => {
    const enabled = new NyxToolCallStreamParser(true)
    const bad = [
      ...enabled.push('<nyx_tool_call>{"name":"broken", not-json}</nyx_tool_call>'),
      ...enabled.flush(),
    ]
    expect(bad).toHaveLength(1)
    expect(bad[0]?.type).toBe('tool-call')
    if (bad[0]?.type === 'tool-call') {
      expect(bad[0].call.name).toBe('broken')
      expect(bad[0].call.argumentsError).toBeTruthy()
    }

    const disabled = new NyxToolCallStreamParser(false)
    const raw = '<nyx_tool_call>{"name":"noop","arguments":{}}</nyx_tool_call>'
    const plain = [...disabled.push(raw), ...disabled.flush()]
    expect(plain).toEqual([{ type: 'text-delta', delta: raw }])
  })
})

describe('createCliPlanDriver — Claude CLI protocol', () => {
  it('streams deltas, passes base64 images, strips API keys, and reuses warm processes across prefix turns', async () => {
    const fakeClaude = makeTempScript('fake-claude.mjs', `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let turn = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  turn += 1
  const msg = JSON.parse(line)
  const content = msg.message?.content ?? []
  const hasImage = Array.isArray(content) && content.some(b => b.type === 'image' && b.source?.data === 'AQID')
  const leaked = Boolean(process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || process.env.NYX_AUTH_TOKEN)
  const text = 'pid=' + process.pid + ';turn=' + turn + ';img=' + hasImage + ';leaked=' + leaked
  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'plan-' + turn } } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: text.slice(0, 10) } } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: text.slice(10) } } }) + '\\n')
  process.stdout.write(JSON.stringify({
    type: 'result',
    is_error: false,
    usage: { input_tokens: 100 * turn, output_tokens: 20 * turn, cache_read_input_tokens: 50 * turn, cache_creation_input_tokens: 10 },
  }) + '\\n')
})
`)
    const { launch, invocations } = makeSubprocessLauncher(fakeClaude, {
      ANTHROPIC_API_KEY: 'sk-ant-must-be-stripped',
      OPENAI_API_KEY: 'sk-openai-must-be-stripped',
      NYX_AUTH_TOKEN: 'nyx-secret-must-be-stripped',
    })
    const handle = createCliPlanDriver({ vendor: 'claude', providerId: 'claude-plan', launch })
    const llm = new NyxLlmService()
    llm.setDriver('claude-plan', handle.driver)

    try {
      const m1 = {
        role: 'user' as const,
        content: 'Describe this image.',
        attachments: [{ kind: 'image' as const, mimeType: 'image/png', dataBase64: 'AQID' }],
      }
      const turn1 = await llm.complete({
        route: 'claude-plan/sonnet',
        sessionId: 'sess-warm',
        systemPrompt: 'Be concise.',
        messages: [m1],
        reasoningEffort: 'medium',
      })
      expect(turn1.text).toContain('turn=1;img=true;leaked=false')
      expect(turn1.thinking).toBe('plan-1')
      expect(turn1.usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 10 })
      expect(invocations).toHaveLength(1)
      expect(invocations[0]?.args).toContain('--tools')
      expect(invocations[0]?.args).toContain('--model')
      expect(invocations[0]?.args).toContain('sonnet')
      expect(invocations[0]?.unsetEnv).toEqual(PLAN_UNSET_ENV)

      // Pure prefix extension -> reuses the exact same warm child process!
      const turn2 = await llm.complete({
        route: 'claude-plan/sonnet',
        sessionId: 'sess-warm',
        systemPrompt: 'Be concise.',
        messages: [m1, { role: 'assistant', content: turn1.text }, { role: 'user', content: 'Follow up' }],
        reasoningEffort: 'medium',
      })
      expect(invocations).toHaveLength(1)
      const pid1 = /pid=(\d+)/.exec(turn1.text)?.[1]
      const pid2 = /pid=(\d+)/.exec(turn2.text)?.[1]
      expect(pid1).toBeTruthy()
      expect(pid2).toBe(pid1)
      expect(turn2.text).toContain('turn=2;img=false;leaked=false')

      // Diverged history -> spawns a fresh CLI process cleanly.
      const turn3 = await llm.complete({
        route: 'claude-plan/sonnet',
        sessionId: 'sess-warm',
        systemPrompt: 'Be concise.',
        messages: [{ role: 'user', content: 'Brand new branch' }],
        reasoningEffort: 'medium',
      })
      expect(invocations).toHaveLength(2)
      expect(turn3.text).toContain('turn=1;')
    } finally {
      handle.close()
    }
  })

  it('falls back to assistant message block on non-streaming retry and classifies auth vs 429 subscription limits', async () => {
    const fakeClaude = makeTempScript('fake-claude-errors.mjs', `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const prompt = JSON.stringify(JSON.parse(line))
  if (prompt.includes('TRIGGER_AUTH')) {
    process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in. Please run claude auth login.' }) + '\\n')
    process.exit(0)
  }
  if (prompt.includes('TRIGGER_LIMIT')) {
    process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'You have hit your usage limit / quota exceeded. Try again later.' }) + '\\n')
    process.exit(0)
  }
  // Emit only assistant message without stream_event deltas
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Retry answer works.' }] } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 0 } }) + '\\n')
})
`)
    let signedOutCount = 0
    const { launch } = makeSubprocessLauncher(fakeClaude)
    const handle = createCliPlanDriver({
      vendor: 'claude',
      providerId: 'claude-plan',
      launch,
      onSignedOut: () => { signedOutCount += 1 },
    })
    const llm = new NyxLlmService()
    llm.setDriver('claude-plan', handle.driver)

    try {
      const ok = await llm.complete({ route: 'claude-plan/sonnet', messages: [{ role: 'user', content: 'hi' }] })
      expect(ok.text).toBe('Retry answer works.')

      await expect(llm.complete({
        route: 'claude-plan/sonnet',
        messages: [{ role: 'user', content: 'TRIGGER_AUTH' }],
      })).rejects.toThrow(LlmAnswerError)
      expect(signedOutCount).toBe(1)

      let rateErr: unknown
      try {
        await llm.complete({ route: 'claude-plan/sonnet', messages: [{ role: 'user', content: 'TRIGGER_LIMIT' }] })
      } catch (err) {
        rateErr = err
      }
      expect(rateErr).toBeInstanceOf(LlmHttpError)
      expect((rateErr as LlmHttpError).status).toBe(429)
      // Flat-rate plan quota limit must be reported as temporary 'busy', never pay-as-you-go 'no-credit'.
      expect(explainLlmProblem(rateErr)?.kind).toBe('busy')
    } finally {
      handle.close()
    }
  })

  it('kills subprocess cleanly when AbortSignal fires mid-stream', async () => {
    const slowClaude = makeTempScript('slow-claude.mjs', `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', () => {
  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'start ' } } }) + '\\n')
  setTimeout(() => {}, 30000)
})
`)
    const { launch } = makeSubprocessLauncher(slowClaude)
    const handle = createCliPlanDriver({ vendor: 'claude', providerId: 'claude-plan', launch })
    const llm = new NyxLlmService()
    llm.setDriver('claude-plan', handle.driver)
    const ac = new AbortController()

    try {
      const chunks: string[] = []
      await expect(async () => {
        for await (const ev of llm.stream({
          route: 'claude-plan/sonnet',
          messages: [{ role: 'user', content: 'wait' }],
          signal: ac.signal,
        })) {
          if (ev.type === 'text-delta') {
            chunks.push(ev.delta)
            ac.abort()
          }
        }
      }).rejects.toThrow()
      expect(chunks).toEqual(['start '])
    } finally {
      handle.close()
    }
  })
})

describe('createCliPlanDriver — Codex CLI protocol', () => {
  it('streams reasoning/text, ignores transient reconnects, resumes thread_id, and falls back to fresh exec when resume expires', async () => {
    const fakeCodex = makeTempScript('fake-codex.mjs', `
import fs from 'node:fs'
const args = process.argv.slice(2)
const isResume = args[0] === 'exec' && args[1] === 'resume'
const stdin = fs.readFileSync(0, 'utf8')
const leaked = Boolean(process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY)
if (isResume && stdin.includes('EXPIRE_RESUME')) {
  process.stderr.write('thread not found on disk\\n')
  process.exit(1)
}
process.stdout.write(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }) + '\\n')
if (!isResume) {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_abc123' }) + '\\n')
}
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'reasoning', text: 'checking' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'resume=' + isResume + ';leaked=' + leaked + ';len=' + stdin.length } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 45 } }) + '\\n')
`)
    const { launch, invocations } = makeSubprocessLauncher(fakeCodex, {
      OPENAI_API_KEY: 'sk-must-not-bill',
      CODEX_API_KEY: 'sk-codex-must-not-bill',
    })
    const handle = createCliPlanDriver({ vendor: 'codex', providerId: 'codex-plan', launch })
    const llm = new NyxLlmService()
    llm.setDriver('codex-plan', handle.driver)

    try {
      const m1 = { role: 'user' as const, content: 'Hello Codex' }
      const r1 = await llm.complete({ route: 'codex-plan/default', sessionId: 's-codex', messages: [m1] })
      expect(r1.text).toContain('resume=false;leaked=false')
      expect(r1.thinking).toBe('checking')
      expect(r1.usage).toEqual({ inputTokens: 200, outputTokens: 45, cacheReadTokens: 300 })
      expect(invocations[0]?.args).toEqual(['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '-'])

      // Turn 2: automatically uses `exec resume thr_abc123`!
      const m2 = { role: 'assistant' as const, content: r1.text }
      const m3 = { role: 'user' as const, content: 'Next question' }
      const r2 = await llm.complete({ route: 'codex-plan/default', sessionId: 's-codex', messages: [m1, m2, m3] })
      expect(r2.text).toContain('resume=true;leaked=false')
      expect(invocations[1]?.args).toEqual(['exec', 'resume', 'thr_abc123', '--json', '--skip-git-repo-check', '-'])

      // Turn 3: resume fails before output -> transparent fallback to fresh `exec`!
      const r3 = await llm.complete({
        route: 'codex-plan/default',
        sessionId: 's-codex',
        messages: [m1, m2, m3, { role: 'assistant', content: r2.text }, { role: 'user', content: 'EXPIRE_RESUME' }],
      })
      expect(r3.text).toContain('resume=false;leaked=false')
      expect(invocations).toHaveLength(4)
      const astra = { route: 'codex-plan/gpt-6.3-astra', sessionId: 'evaluations', reasoningEffort: 'medium' as const }
      const start = await llm.complete({ ...astra, messages: [m1] })
      const more = [m1, { ...m2, content: start.text }, m3]
      await llm.complete({ ...astra, messages: more })
      expect(invocations[4]?.args.slice(-5)).toEqual(['--model', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="medium"', '-'])
      expect(invocations[5]?.args).toEqual(['exec', 'resume', 'thr_abc123', '--json', '--skip-git-repo-check', '--model', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="medium"', '-'])
      await llm.complete({ ...astra, reasoningEffort: 'max', messages: more })
      expect(invocations[6]?.args).not.toContain('resume')
      expect(invocations[6]?.args).toContain('model_reasoning_effort="xhigh"')
    } finally {
      handle.close()
    }
  })
})

describe('createCliPlanDriver — Antigravity CLI protocol', () => {
  it('reuses warm process, streams step_update deltas, converts cumulative usage to per-turn deltas, and strips Gemini keys', async () => {
    const fakeAgy = makeTempScript('fake-agy.mjs', `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let turn = 0
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv_1' }) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  turn += 1
  const payload = JSON.parse(line)
  const leaked = Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'thought', text_delta: 'think-' + turn } }) + '\\n')
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', status: 'ACTIVE', text_delta: 'agy=' + turn } }) + '\\n')
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', status: 'ACTIVE', text_delta: ';leaked=' + leaked + ';has=' + Boolean(payload.message?.content) } }) + '\\n')
  // Cumulative usage across turns (turn 1: 100/20, turn 2: 260/55 -> delta 160/35)
  const cumIn = turn === 1 ? 100 : 260
  const cumOut = turn === 1 ? 20 : 55
  process.stdout.write(JSON.stringify({ event: 'result', status: 'success', usage: { input_tokens: cumIn, output_tokens: cumOut, cache_read_input_tokens: turn * 10 } }) + '\\n')
})
`)
    const { launch, invocations } = makeSubprocessLauncher(fakeAgy, {
      GEMINI_API_KEY: 'gm-must-not-bill',
      GOOGLE_API_KEY: 'gg-must-not-bill',
    })
    const handle = createCliPlanDriver({ vendor: 'antigravity', providerId: 'antigravity-plan', launch })
    const llm = new NyxLlmService()
    llm.setDriver('antigravity-plan', handle.driver)

    try {
      const m1 = { role: 'user' as const, content: 'Hi Antigravity' }
      const t1 = await llm.complete({ route: 'antigravity-plan/gemini-helium', sessionId: 's-agy', messages: [m1] })
      expect(t1.text).toBe('agy=1;leaked=false;has=true')
      expect(t1.thinking).toBe('think-1')
      expect(t1.usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 10 })

      const t2 = await llm.complete({
        route: 'antigravity-plan/gemini-helium',
        sessionId: 's-agy',
        messages: [m1, { role: 'assistant', content: t1.text }, { role: 'user', content: 'Turn 2' }],
      })
      expect(invocations).toHaveLength(1)
      expect(t2.text).toBe('agy=2;leaked=false;has=true')
      expect(t2.usage).toEqual({ inputTokens: 160, outputTokens: 35, cacheReadTokens: 10 })
    } finally {
      handle.close()
    }
  })
})
