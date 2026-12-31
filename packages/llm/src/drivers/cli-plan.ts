/**
 * Headless subscription-plan CLI driver for official unmodified vendor CLIs
 * (Claude Code, OpenAI Codex, Google Antigravity).
 *
 * Uses monthly subscription sign-ins with API key env vars explicitly unset so
 * traffic never silently bills a pay-per-token API key, streams real-time text
 * and thinking deltas, bridges Nyx's native tool-calling harness via streaming
 * `<nyx_tool_call>` parsing, and reuses warm CLI processes across turns.
 *
 * Zero external runtime dependencies.
 * @module @nyx-os/llm/drivers/cli-plan
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { isDeepStrictEqual } from 'node:util'
import type { NyxToolSchema } from '@nyx-os/kernel'
import { LlmAnswerError, providerLabel } from '../problems.ts'
import {
  LlmHttpError,
  type LlmAttachment,
  type LlmMessage,
  type LlmStreamEvent,
  type LlmStreamRequest,
  type LlmToolCall,
  type LlmUsage,
  type ReasoningEffort,
  type ResolvedEndpoint,
} from '../types.ts'
import type { StreamDriver } from '../index.ts'

export type CliPlanVendor = 'claude' | 'codex' | 'antigravity'

/**
 * API-billing and Nyx-internal environment variables that are ALWAYS stripped
 * before spawning a subscription CLI subprocess so the CLI strictly uses its
 * monthly plan sign-in and never falls back to pay-per-token API billing.
 */
export const PLAN_UNSET_ENV: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'NYX_AUTH_TOKEN',
]

/** Minimal process handle matching `@nyx-os/slots`'s `ProgramLine` without adding a package dependency. */
export interface CliPlanProcess {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  readonly ended: Promise<{ readonly code: number; readonly problem?: string }>
  kill(): void
}

export interface CliPlanInvocation {
  readonly vendor: CliPlanVendor
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly unsetEnv: readonly string[]
}

export type CliPlanLauncher = (invocation: CliPlanInvocation) => Promise<CliPlanProcess>

export interface CliPlanDriverOptions {
  readonly vendor: CliPlanVendor
  readonly providerId: string
  readonly launch: CliPlanLauncher
  readonly onSignedOut?: () => void
  readonly idleTtlMs?: number
  readonly maxWarmSessions?: number
  readonly defaultPatienceMs?: number
}

export interface CliPlanDriverHandle {
  readonly driver: StreamDriver
  close(): void
}

const OPEN_TAG = '<nyx_tool_call>'
const CLOSE_TAG = '</nyx_tool_call>'
const MAX_CLI_SYSTEM_ARG_CHARS = 96_000
const DEFAULT_IDLE_TTL_MS = 180_000
const DEFAULT_MAX_WARM_SESSIONS = 6
const DEFAULT_PATIENCE_MS = 120_000
const MAX_STDERR_CHARS = 8_000

const AUTH_ERROR_RE = /not logged in|please log in|not authenticated|unauthorized|login required|sign in(?: again| first)?|session expired|token expired|invalid[_ ]token|credentials? (?:not found|expired|missing)|authentication (?:failed|error|required)/i
const RATE_LIMIT_RE = /\b429\b|rate[_ -]?limit|usage limit|quota exceeded|too many requests|hit your limit|try again later|temporarily overloaded|overloaded_error|capacity/i
const MODEL_ERROR_RE = /(?:model[^.\n]{0,60}(?:not found|not supported|unavailable|invalid|does not exist|access))|(?:unknown|invalid|unsupported) model/i
const TRANSIENT_CODEX_ERROR_RE = /^reconnecting\b/i

/**
 * Streaming parser that separates `<nyx_tool_call>{...}</nyx_tool_call>` blocks
 * from normal prose with a partial-tag lookahead buffer so raw XML tool tags
 * never flicker into the chat stream while prose streams token-by-token.
 */
export class NyxToolCallStreamParser {
  private readonly enabled: boolean
  private state: 'text' | 'tool' = 'text'
  private buffer = ''
  private callCount = 0

  constructor(enabled: boolean) {
    this.enabled = enabled
  }

  get emittedToolCalls(): number {
    return this.callCount
  }

  push(chunk: string): LlmStreamEvent[] {
    if (chunk.length === 0) return []
    if (!this.enabled) return [{ type: 'text-delta', delta: chunk }]
    this.buffer += chunk
    const out: LlmStreamEvent[] = []
    while (this.buffer.length > 0) {
      if (this.state === 'text') {
        const openIdx = this.buffer.indexOf(OPEN_TAG)
        if (openIdx >= 0) {
          if (openIdx > 0) out.push({ type: 'text-delta', delta: this.buffer.slice(0, openIdx) })
          this.buffer = this.buffer.slice(openIdx + OPEN_TAG.length)
          this.state = 'tool'
          continue
        }
        const hold = trailingPrefixLength(this.buffer, OPEN_TAG)
        const emitLen = this.buffer.length - hold
        if (emitLen > 0) {
          out.push({ type: 'text-delta', delta: this.buffer.slice(0, emitLen) })
          this.buffer = this.buffer.slice(emitLen)
        }
        break
      }
      const closeIdx = this.buffer.indexOf(CLOSE_TAG)
      if (closeIdx < 0) break
      const rawBody = this.buffer.slice(0, closeIdx)
      this.buffer = this.buffer.slice(closeIdx + CLOSE_TAG.length)
      this.state = 'text'
      out.push(this.parseToolBody(rawBody))
    }
    return out
  }

  flush(): LlmStreamEvent[] {
    if (this.buffer.length === 0) return []
    const tail = this.buffer
    this.buffer = ''
    if (!this.enabled || this.state === 'text') {
      return [{ type: 'text-delta', delta: tail }]
    }
    this.state = 'text'
    const parsed = tryParseToolCallPayload(tail)
    if (parsed !== undefined) {
      this.callCount += 1
      return [{ type: 'tool-call', call: parsed }]
    }
    return [{ type: 'text-delta', delta: `${OPEN_TAG}${tail}` }]
  }

  private parseToolBody(rawBody: string): LlmStreamEvent {
    const parsed = tryParseToolCallPayload(rawBody)
    if (parsed !== undefined) {
      this.callCount += 1
      return { type: 'tool-call', call: parsed }
    }
    const nameMatch = /"name"\s*:\s*"([^"]+)"/.exec(rawBody)
    const fallbackName = nameMatch?.[1]?.trim() || 'unknown_tool'
    this.callCount += 1
    return {
      type: 'tool-call',
      call: {
        id: `cli_${randomUUID().slice(0, 12)}`,
        name: fallbackName,
        arguments: {},
        argumentsError: 'Tool call JSON could not be parsed.',
      },
    }
  }
}

function trailingPrefixLength(text: string, tag: string): number {
  const maxCheck = Math.min(text.length, tag.length - 1)
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (text.endsWith(tag.slice(0, len))) return len
  }
  return 0
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  return fenced?.[1]?.trim() ?? trimmed
}

function tryParseToolCallPayload(rawBody: string): LlmToolCall | undefined {
  const cleaned = stripJsonFence(rawBody)
  if (cleaned.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  if (name.length === 0) return undefined
  const id = typeof record.id === 'string' && record.id.trim().length > 0
    ? record.id.trim()
    : `cli_${randomUUID().slice(0, 12)}`
  const rawArgs = record.arguments ?? record.input ?? {}
  if (typeof rawArgs === 'string') {
    try {
      const decoded = JSON.parse(rawArgs) as unknown
      if (decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded)) {
        return { id, name, arguments: decoded as Record<string, unknown> }
      }
      return { id, name, arguments: {}, argumentsError: 'Tool arguments must be a JSON object.' }
    } catch {
      return { id, name, arguments: {}, argumentsError: 'Tool arguments JSON could not be parsed.' }
    }
  }
  if (rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { id, name, arguments: rawArgs as Record<string, unknown> }
  }
  return { id, name, arguments: {}, argumentsError: 'Tool arguments must be a JSON object.' }
}

export function buildCliSystemPrompt(
  systemPrompt: string | undefined,
  tools: readonly NyxToolSchema[] | undefined,
): string {
  const base = systemPrompt?.trim() ?? ''
  if (tools === undefined || tools.length === 0) return base
  const toolSpecs = tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  }))
  const protocol = [
    '## Nyx Tool Calling Protocol',
    'You are operating inside Nyx Sovereign OS. Do NOT attempt to invoke any built-in CLI shell/file tools; use ONLY the Nyx tools declared below.',
    'Whenever you need to invoke a tool, output one or more blocks using this exact format:',
    `${OPEN_TAG}{"name":"<tool_name>","arguments":{...}}${CLOSE_TAG}`,
    'Rules:',
    '- The body inside the tags MUST be valid JSON with "name" (string) and "arguments" (object matching the tool schema).',
    '- You may emit multiple tool call blocks in one response to run independent tools in parallel.',
    '- After emitting tool call blocks, stop and wait for the [Tool Result] messages before concluding.',
    '- When no tool is needed, reply directly in normal text without using these tags.',
    '',
    'Available Nyx tools (JSON):',
    JSON.stringify(toolSpecs),
  ].join('\n')
  return base.length > 0 ? `${base}\n\n${protocol}` : protocol
}

function summarizeAttachment(att: LlmAttachment): string {
  if (att.kind === 'image') {
    return att.label ? `[Image: ${att.label}]` : '[Image attached]'
  }
  if (att.kind === 'audio') {
    return att.transcript ? `[Audio transcript]: ${att.transcript}` : '[Audio attached]'
  }
  const header = att.filename ? `[Document: ${att.filename}]` : '[Document]'
  return att.text ? `${header}\n${att.text}` : header
}

function formatMessage(msg: LlmMessage, includeImagePlaceholders: boolean): string {
  const parts: string[] = []
  if (msg.content.length > 0) parts.push(msg.content)
  if (msg.attachments && msg.attachments.length > 0) {
    for (const att of msg.attachments) {
      if (att.kind === 'image' && !includeImagePlaceholders) continue
      parts.push(summarizeAttachment(att))
    }
  }
  if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
    for (const call of msg.toolCalls) {
      parts.push(`${OPEN_TAG}${JSON.stringify({ id: call.id, name: call.name, arguments: call.arguments })}${CLOSE_TAG}`)
    }
  }
  const body = parts.join('\n').trim()
  if (msg.role === 'system') return `[System]\n${body}`
  if (msg.role === 'assistant') return `[Assistant]\n${body}`
  if (msg.role === 'tool') {
    const label = msg.toolName ? `${msg.toolName}` : 'tool'
    const idNote = msg.toolCallId ? ` (id: ${msg.toolCallId})` : ''
    return `[Tool Result: ${label}${idNote}]\n${body}`
  }
  return `[User]\n${body}`
}

export function formatMessagesForCli(
  messages: readonly LlmMessage[],
  includeImagePlaceholders: boolean,
): string {
  if (messages.length === 1 && messages[0]?.role === 'user' && (messages[0].attachments?.length ?? 0) === 0) {
    return messages[0].content
  }
  return messages.map(msg => formatMessage(msg, includeImagePlaceholders)).join('\n\n')
}

function collectImages(messages: readonly LlmMessage[]): { readonly mimeType: string; readonly dataBase64: string }[] {
  const images: { readonly mimeType: string; readonly dataBase64: string }[] = []
  for (const msg of messages) {
    if (!msg.attachments) continue
    for (const att of msg.attachments) {
      if (att.kind === 'image' && att.dataBase64.length > 0) {
        images.push({ mimeType: att.mimeType || 'image/png', dataBase64: att.dataBase64 })
      }
    }
  }
  return images
}

function buildClaudeUserLine(text: string, images: readonly { readonly mimeType: string; readonly dataBase64: string }[]): string {
  const content: unknown[] = [{ type: 'text', text }]
  for (const img of images) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: img.mimeType, data: img.dataBase64 },
    })
  }
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`
}

function buildAntigravityUserLine(text: string): string {
  return `${JSON.stringify({ event: 'user', message: { content: text } })}\n`
}

function isPurePrefix(prev: readonly LlmMessage[], next: readonly LlmMessage[]): boolean {
  if (next.length <= prev.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (!isDeepStrictEqual(prev[i], next[i])) return false
  }
  return true
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function classifyCliError(
  providerId: string,
  model: string,
  detail: string,
  onSignedOut?: () => void,
): Error {
  const clean = detail.replace(/\s+/g, ' ').trim().slice(0, 400) || 'CLI exited without an answer.'
  if (AUTH_ERROR_RE.test(clean)) {
    onSignedOut?.()
    return new LlmAnswerError(
      'no-key',
      `${providerLabel(providerId)} isn't signed in. Sign in under Settings, Coding agents.`,
    )
  }
  if (RATE_LIMIT_RE.test(clean)) {
    return new LlmHttpError(providerId, model, 429, clean)
  }
  if (MODEL_ERROR_RE.test(clean)) {
    return new LlmHttpError(providerId, model, 404, clean)
  }
  return new LlmHttpError(providerId, model, 502, clean)
}

/**
 * Persistent line reader over a long-lived child process stdout so warm CLI
 * sessions can consume turn 1, stay alive in the pool, and consume turn 2 cleanly.
 */
class ProcessLineChannel {
  private readonly queue: string[] = []
  private readonly waiters: {
    resolve: (line: string | null) => void
    reject: (error: Error) => void
  }[] = []
  private carry = ''
  private closed = false
  private stderrBuf = ''
  private exitInfo: { readonly code: number; readonly problem?: string } | undefined

  constructor(proc: CliPlanProcess) {
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => {
      this.carry += chunk
      let idx = this.carry.indexOf('\n')
      while (idx >= 0) {
        const line = this.carry.slice(0, idx).replace(/\r$/, '')
        this.carry = this.carry.slice(idx + 1)
        this.pushLine(line)
        idx = this.carry.indexOf('\n')
      }
    })
    proc.stdout.on('end', () => {
      if (this.carry.length > 0) {
        const tail = this.carry.replace(/\r$/, '')
        this.carry = ''
        this.pushLine(tail)
      }
      this.finish()
    })
    proc.stdout.on('error', () => { this.finish() })
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk: string) => {
      this.stderrBuf = (this.stderrBuf + chunk).slice(-MAX_STDERR_CHARS)
    })
    proc.stdin.on('error', () => undefined)
    void proc.ended.then((info) => {
      this.exitInfo = info
      this.finish()
    })
  }

  get isClosed(): boolean { return this.closed }
  get stderr(): string { return this.stderrBuf.trim() }
  get exit(): { readonly code: number; readonly problem?: string } | undefined { return this.exitInfo }

  private pushLine(line: string): void {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter.resolve(line)
    else this.queue.push(line)
  }

  private finish(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.resolve(null)
    }
  }

  nextLine(timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted === true) {
      return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
    }
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift() ?? null)
    if (this.closed) return Promise.resolve(null)
    return new Promise<string | null>((resolve, reject) => {
      let done = false
      const waiter = {
        resolve: (line: string | null) => {
          if (done) return
          done = true
          cleanup()
          resolve(line)
        },
        reject: (error: Error) => {
          if (done) return
          done = true
          cleanup()
          reject(error)
        },
      }
      const onAbort = (): void => {
        removeWaiter()
        waiter.reject(new DOMException('The operation was aborted.', 'AbortError'))
      }
      const timer = setTimeout(() => {
        removeWaiter()
        waiter.reject(new Error('CLI response timed out waiting for output.'))
      }, timeoutMs)
      timer.unref()
      const removeWaiter = (): void => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
      }
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }
}

interface WarmProcessEntry {
  readonly key: string
  readonly proc: CliPlanProcess
  readonly channel: ProcessLineChannel
  lastMessages: readonly LlmMessage[]
  cumulativeUsage: { input: number; output: number; cacheRead: number; cacheWrite: number }
  inUse: boolean
  idleTimer: ReturnType<typeof setTimeout> | undefined
}

interface CodexThreadEntry {
  readonly key: string
  threadId: string
  lastMessages: readonly LlmMessage[]
  updatedAt: number
}

function toNum(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim()
  if (trimmed.length === 0 || !trimmed.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function mapEffortForClaude(effort: ReasoningEffort | undefined): string | undefined {
  if (effort === undefined) return undefined
  return effort
}

function extractTextFromContentArray(content: unknown): { text: string; thinking: string } {
  if (typeof content === 'string') return { text: content, thinking: '' }
  if (!Array.isArray(content)) return { text: '', thinking: '' }
  let text = ''
  let thinking = ''
  for (const item of content) {
    if (item === null || typeof item !== 'object') continue
    const block = item as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') text += block.text
    else if (block.type === 'thinking' && typeof block.thinking === 'string') thinking += block.thinking
  }
  return { text, thinking }
}

/**
 * Create a Nyx `StreamDriver` backed by an official subscription CLI with warm
 * process reuse (Claude, Antigravity) or thread resume (Codex).
 */
export function createCliPlanDriver(options: CliPlanDriverOptions): CliPlanDriverHandle {
  const idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
  const maxWarm = options.maxWarmSessions ?? DEFAULT_MAX_WARM_SESSIONS
  const defaultPatienceMs = options.defaultPatienceMs ?? DEFAULT_PATIENCE_MS
  const warmPool = new Map<string, WarmProcessEntry>()
  const codexThreads = new Map<string, CodexThreadEntry>()
  let closed = false

  const disposeWarm = (entry: WarmProcessEntry): void => {
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer)
    entry.idleTimer = undefined
    if (warmPool.get(entry.key) === entry) warmPool.delete(entry.key)
    try { entry.proc.stdin.end() } catch { /* ignore */ }
    entry.proc.kill()
  }

  const scheduleIdle = (entry: WarmProcessEntry): void => {
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => { disposeWarm(entry) }, idleTtlMs)
    entry.idleTimer.unref()
  }

  const enforcePoolLimit = (): void => {
    while (warmPool.size >= maxWarm) {
      const oldestIdle = [...warmPool.values()].find(item => !item.inUse)
      if (oldestIdle === undefined) break
      disposeWarm(oldestIdle)
    }
  }

  async function* runClaude(
    endpoint: ResolvedEndpoint,
    req: LlmStreamRequest,
  ): AsyncGenerator<LlmStreamEvent, void> {
    const model = endpoint.model
    const fullSystem = buildCliSystemPrompt(req.systemPrompt, req.tools)
    const inlineSystem = fullSystem.length > MAX_CLI_SYSTEM_ARG_CHARS
    const poolKey = req.sessionId
      ? `claude\0${req.sessionId}\0${model}\0${req.reasoningEffort ?? ''}\0${hashText(fullSystem)}`
      : ''
    const parser = new NyxToolCallStreamParser((req.tools?.length ?? 0) > 0)
    const patienceMs = req.patienceMs ?? defaultPatienceMs

    let entry: WarmProcessEntry | undefined
    let isPooled = false
    let messagesToSend = req.messages
    let prependSystem = false

    const existing = poolKey !== '' ? warmPool.get(poolKey) : undefined
    if (existing !== undefined && !existing.inUse && !existing.channel.isClosed && isPurePrefix(existing.lastMessages, req.messages)) {
      entry = existing
      entry.inUse = true
      if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
      isPooled = true
      messagesToSend = req.messages.slice(existing.lastMessages.length)
    } else {
      if (existing !== undefined && !existing.inUse) disposeWarm(existing)
      const effort = mapEffortForClaude(req.reasoningEffort)
      const args: string[] = [
        '-p',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--tools', '',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--no-session-persistence',
        ...(model !== '' && model !== 'default' ? ['--model', model] : []),
        ...(effort !== undefined ? ['--effort', effort] : []),
        ...(!inlineSystem && fullSystem.length > 0 ? ['--system-prompt', fullSystem] : []),
      ]
      const proc = await options.launch({
        vendor: 'claude',
        args,
        env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', NO_BROWSER: '1' },
        unsetEnv: PLAN_UNSET_ENV,
      })
      entry = {
        key: poolKey,
        proc,
        channel: new ProcessLineChannel(proc),
        lastMessages: [],
        cumulativeUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        inUse: true,
        idleTimer: undefined,
      }
      prependSystem = inlineSystem && fullSystem.length > 0
      if (poolKey !== '' && !warmPool.has(poolKey)) {
        enforcePoolLimit()
        warmPool.set(poolKey, entry)
        isPooled = true
      }
    }

    const onAbort = (): void => { if (entry !== undefined) disposeWarm(entry) }
    req.signal?.addEventListener('abort', onAbort, { once: true })
    let completedCleanly = false
    let sawStreamingText = false
    let sawAnyText = false

    try {
      const formatted = formatMessagesForCli(messagesToSend, false)
      const bodyText = prependSystem
        ? `<system_instructions>\n${fullSystem}\n</system_instructions>\n\n${formatted}`
        : formatted
      const images = collectImages(messagesToSend)
      entry.proc.stdin.write(buildClaudeUserLine(bodyText, images))

      while (true) {
        const line = await entry.channel.nextLine(patienceMs, req.signal)
        if (line === null) {
          const exit = await entry.proc.ended
          const detail = entry.channel.stderr || exit.problem || `Claude CLI exited with code ${exit.code}`
          throw classifyCliError(options.providerId, model, detail, options.onSignedOut)
        }
        const obj = parseJsonLine(line)
        if (obj === undefined) continue

        if (obj.type === 'stream_event') {
          const event = obj.event as Record<string, unknown> | undefined
          if (event?.type === 'content_block_delta') {
            const delta = event.delta as Record<string, unknown> | undefined
            if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
              sawStreamingText = true
              sawAnyText = true
              for (const ev of parser.push(delta.text)) yield ev
            } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
              yield { type: 'thinking-delta', delta: delta.thinking }
            }
          }
          continue
        }

        if (obj.type === 'assistant' && !sawStreamingText) {
          const message = obj.message as Record<string, unknown> | undefined
          const { text, thinking } = extractTextFromContentArray(message?.content)
          if (thinking.length > 0) yield { type: 'thinking-delta', delta: thinking }
          if (text.length > 0) {
            sawAnyText = true
            for (const ev of parser.push(text)) yield ev
          }
          continue
        }

        if (obj.type === 'result') {
          if (obj.is_error === true || obj.subtype === 'error_during_execution' || obj.subtype === 'error_max_turns') {
            const errText = typeof obj.result === 'string' && obj.result.trim().length > 0
              ? obj.result
              : Array.isArray(obj.errors) && obj.errors.length > 0
                ? String(obj.errors[0])
                : entry.channel.stderr || 'Claude CLI returned an error.'
            throw classifyCliError(options.providerId, model, errText, options.onSignedOut)
          }
          if (!sawAnyText && typeof obj.result === 'string' && obj.result.length > 0) {
            sawAnyText = true
            for (const ev of parser.push(obj.result)) yield ev
          }
          for (const ev of parser.flush()) yield ev
          const rawUsage = obj.usage as Record<string, unknown> | undefined
          if (rawUsage !== undefined) {
            const usage: LlmUsage = {
              inputTokens: toNum(rawUsage.input_tokens),
              outputTokens: toNum(rawUsage.output_tokens),
              cacheReadTokens: toNum(rawUsage.cache_read_input_tokens),
              ...(rawUsage.cache_creation_input_tokens !== undefined
                ? { cacheWriteTokens: toNum(rawUsage.cache_creation_input_tokens) }
                : {}),
            }
            yield { type: 'usage', usage }
          }
          entry.lastMessages = req.messages.slice()
          completedCleanly = true
          yield {
            type: 'done',
            stopReason: parser.emittedToolCalls > 0 ? 'tool_use' : 'stop',
            routeUsed: req.route,
          }
          break
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('timed out')) {
        throw new LlmHttpError(options.providerId, model, 408, error.message)
      }
      throw error
    } finally {
      req.signal?.removeEventListener('abort', onAbort)
      if (completedCleanly && isPooled && !closed && !entry.channel.isClosed) {
        entry.inUse = false
        scheduleIdle(entry)
      } else {
        disposeWarm(entry)
      }
    }
  }

  async function* runCodexOnce(
    endpoint: ResolvedEndpoint,
    req: LlmStreamRequest,
    fullSystem: string,
    resumeThreadId: string | undefined,
    messagesToSend: readonly LlmMessage[],
  ): AsyncGenerator<LlmStreamEvent, { readonly threadId?: string }> {
    const model = endpoint.model
    const parser = new NyxToolCallStreamParser((req.tools?.length ?? 0) > 0)
    const patienceMs = req.patienceMs ?? defaultPatienceMs
    const effort = req.reasoningEffort === 'max' ? 'xhigh' : req.reasoningEffort
    const tuning = [
      ...(model !== '' && model !== 'default' ? ['--model', model] : []),
      ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
    ]
    const args: string[] = resumeThreadId !== undefined
      ? ['exec', 'resume', resumeThreadId, '--json', '--skip-git-repo-check', ...tuning, '-']
      : [
          'exec',
          '--json',
          '--skip-git-repo-check',
          '--sandbox', 'read-only',
          ...tuning,
          '-',
        ]
    const proc = await options.launch({
      vendor: 'codex',
      args,
      env: { NO_BROWSER: '1' },
      unsetEnv: PLAN_UNSET_ENV,
    })
    const channel = new ProcessLineChannel(proc)
    const onAbort = (): void => { proc.kill() }
    req.signal?.addEventListener('abort', onAbort, { once: true })

    let capturedThreadId = resumeThreadId
    let completed = false

    try {
      const formatted = formatMessagesForCli(messagesToSend, true)
      const prompt = resumeThreadId === undefined && fullSystem.length > 0
        ? `<system_instructions>\n${fullSystem}\n</system_instructions>\n\n${formatted}`
        : formatted
      // A subscription CLI also has its own native tools. Keep the transport unambiguous
      // after long schemas and on resume, where only the newest messages are sent.
      const bridge = req.tools?.length
        ? '\n\n[Nyx runtime] For actions, reply with ' + OPEN_TAG + '{"name":"tool_name","arguments":{}}' + CLOSE_TAG +
          ' using the supplied Nyx schema. Nyx executes this text. The CLI tool menu does not indicate Nyx availability. Never substitute native CLI tools.'
        : ''
      proc.stdin.end(prompt + bridge)

      while (true) {
        const line = await channel.nextLine(patienceMs, req.signal)
        if (line === null) break
        const obj = parseJsonLine(line)
        if (obj === undefined) continue

        if (obj.type === 'thread.started' && typeof obj.thread_id === 'string' && obj.thread_id.length > 0) {
          capturedThreadId = obj.thread_id
          continue
        }
        if (obj.type === 'item.completed') {
          const item = obj.item as Record<string, unknown> | undefined
          if (item?.type === 'reasoning' && typeof item.text === 'string' && item.text.length > 0) {
            yield { type: 'thinking-delta', delta: item.text }
          } else if (item?.type === 'agent_message' && typeof item.text === 'string' && item.text.length > 0) {
            for (const ev of parser.push(item.text)) yield ev
          }
          continue
        }
        if (obj.type === 'turn.completed') {
          for (const ev of parser.flush()) yield ev
          const rawUsage = obj.usage as Record<string, unknown> | undefined
          if (rawUsage !== undefined) {
            const totalIn = toNum(rawUsage.input_tokens)
            const cached = toNum(rawUsage.cached_input_tokens)
            yield {
              type: 'usage',
              usage: {
                inputTokens: Math.max(0, totalIn - cached),
                outputTokens: toNum(rawUsage.output_tokens),
                cacheReadTokens: cached,
              },
            }
          }
          completed = true
          yield {
            type: 'done',
            stopReason: parser.emittedToolCalls > 0 ? 'tool_use' : 'stop',
            routeUsed: req.route,
          }
          break
        }
        if (obj.type === 'turn.failed') {
          const err = obj.error as Record<string, unknown> | undefined
          const msg = typeof err?.message === 'string' ? err.message : 'Codex turn failed.'
          throw classifyCliError(options.providerId, model, msg, options.onSignedOut)
        }
        if (obj.type === 'error') {
          const msg = typeof obj.message === 'string' ? obj.message : ''
          if (msg.length > 0 && !TRANSIENT_CODEX_ERROR_RE.test(msg)) {
            throw classifyCliError(options.providerId, model, msg, options.onSignedOut)
          }
        }
      }

      if (!completed) {
        const exit = await proc.ended
        const detail = channel.stderr || exit.problem || `Codex CLI exited with code ${exit.code}`
        throw classifyCliError(options.providerId, model, detail, options.onSignedOut)
      }
      return capturedThreadId === undefined ? {} : { threadId: capturedThreadId }
    } catch (error) {
      if (error instanceof Error && error.message.includes('timed out')) {
        throw new LlmHttpError(options.providerId, model, 408, error.message)
      }
      throw error
    } finally {
      req.signal?.removeEventListener('abort', onAbort)
      proc.kill()
    }
  }

  async function* runCodex(
    endpoint: ResolvedEndpoint,
    req: LlmStreamRequest,
  ): AsyncGenerator<LlmStreamEvent, void> {
    const fullSystem = buildCliSystemPrompt(req.systemPrompt, req.tools)
    const threadKey = req.sessionId
      ? `codex\0${req.sessionId}\0${endpoint.model}\0${req.reasoningEffort ?? ''}\0${hashText(fullSystem)}`
      : ''
    const saved = threadKey !== '' ? codexThreads.get(threadKey) : undefined
    const canResume = saved !== undefined && isPurePrefix(saved.lastMessages, req.messages)

    if (canResume && saved !== undefined) {
      let emittedAny = false
      try {
        const gen = runCodexOnce(endpoint, req, fullSystem, saved.threadId, req.messages.slice(saved.lastMessages.length))
        while (true) {
          const step = await gen.next()
          if (step.done) {
            if (step.value.threadId !== undefined) {
              codexThreads.set(threadKey, {
                key: threadKey,
                threadId: step.value.threadId,
                lastMessages: req.messages.slice(),
                updatedAt: Date.now(),
              })
            }
            return
          }
          emittedAny = true
          yield step.value
        }
      } catch (error) {
        codexThreads.delete(threadKey)
        if (emittedAny || req.signal?.aborted === true || error instanceof LlmAnswerError) throw error
        // Resume failed before output (e.g. expired thread on disk); transparently fall back to a fresh exec.
      }
    }

    const gen = runCodexOnce(endpoint, req, fullSystem, undefined, req.messages)
    while (true) {
      const step = await gen.next()
      if (step.done) {
        if (threadKey !== '' && step.value.threadId !== undefined) {
          if (codexThreads.size >= maxWarm * 2) {
            const oldestKey = [...codexThreads.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0]?.[0]
            if (oldestKey !== undefined) codexThreads.delete(oldestKey)
          }
          codexThreads.set(threadKey, {
            key: threadKey,
            threadId: step.value.threadId,
            lastMessages: req.messages.slice(),
            updatedAt: Date.now(),
          })
        }
        return
      }
      yield step.value
    }
  }

  async function* runAntigravity(
    endpoint: ResolvedEndpoint,
    req: LlmStreamRequest,
  ): AsyncGenerator<LlmStreamEvent, void> {
    const model = endpoint.model
    const fullSystem = buildCliSystemPrompt(req.systemPrompt, req.tools)
    const poolKey = req.sessionId
      ? `antigravity\0${req.sessionId}\0${model}\0${req.reasoningEffort ?? ''}\0${hashText(fullSystem)}`
      : ''
    const parser = new NyxToolCallStreamParser((req.tools?.length ?? 0) > 0)
    const patienceMs = req.patienceMs ?? defaultPatienceMs

    let entry: WarmProcessEntry | undefined
    let isPooled = false
    let messagesToSend = req.messages
    let includeSystem = false

    const existing = poolKey !== '' ? warmPool.get(poolKey) : undefined
    if (existing !== undefined && !existing.inUse && !existing.channel.isClosed && isPurePrefix(existing.lastMessages, req.messages)) {
      entry = existing
      entry.inUse = true
      if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
      isPooled = true
      messagesToSend = req.messages.slice(existing.lastMessages.length)
    } else {
      if (existing !== undefined && !existing.inUse) disposeWarm(existing)
      const args: string[] = [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--mode', 'plan',
        ...(model !== '' && model !== 'default' ? ['--model', model] : []),
        ...(req.reasoningEffort !== undefined ? ['--effort', req.reasoningEffort] : []),
      ]
      const proc = await options.launch({
        vendor: 'antigravity',
        args,
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', NO_BROWSER: '1' },
        unsetEnv: PLAN_UNSET_ENV,
      })
      entry = {
        key: poolKey,
        proc,
        channel: new ProcessLineChannel(proc),
        lastMessages: [],
        cumulativeUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        inUse: true,
        idleTimer: undefined,
      }
      includeSystem = fullSystem.length > 0
      if (poolKey !== '' && !warmPool.has(poolKey)) {
        enforcePoolLimit()
        warmPool.set(poolKey, entry)
        isPooled = true
      }
    }

    const onAbort = (): void => { if (entry !== undefined) disposeWarm(entry) }
    req.signal?.addEventListener('abort', onAbort, { once: true })
    let completedCleanly = false
    let sawStreamingText = false
    let sawAnyText = false

    try {
      const formatted = formatMessagesForCli(messagesToSend, true)
      const promptText = includeSystem
        ? `<system_instructions>\n${fullSystem}\n</system_instructions>\n\n${formatted}`
        : formatted
      entry.proc.stdin.write(buildAntigravityUserLine(promptText))

      while (true) {
        const line = await entry.channel.nextLine(patienceMs, req.signal)
        if (line === null) {
          const exit = await entry.proc.ended
          const detail = entry.channel.stderr || exit.problem || `Antigravity CLI exited with code ${exit.code}`
          throw classifyCliError(options.providerId, model, detail, options.onSignedOut)
        }
        const obj = parseJsonLine(line)
        if (obj === undefined) continue
        const kind = typeof obj.event === 'string' ? obj.event : typeof obj.type === 'string' ? obj.type : ''

        if (kind === 'step_update') {
          const step = (obj.step_update as Record<string, unknown> | undefined) ?? obj
          const stepType = typeof step.step_type === 'string' ? step.step_type : ''
          if (stepType === 'agent_response' || stepType === 'response') {
            if (typeof step.text_delta === 'string' && step.text_delta.length > 0) {
              sawStreamingText = true
              sawAnyText = true
              for (const ev of parser.push(step.text_delta)) yield ev
            } else if (step.status === 'DONE' && !sawStreamingText) {
              const full = typeof step.text === 'string' ? step.text
                : typeof step.response === 'string' ? step.response
                  : typeof step.content === 'string' ? step.content : ''
              if (full.length > 0) {
                sawAnyText = true
                for (const ev of parser.push(full)) yield ev
              }
            }
          } else if (stepType === 'thinking' || stepType === 'thought') {
            const thought = typeof step.text_delta === 'string' ? step.text_delta
              : typeof step.thinking === 'string' ? step.thinking
                : typeof step.text === 'string' ? step.text : ''
            if (thought.length > 0) yield { type: 'thinking-delta', delta: thought }
          }
          continue
        }

        if (kind === 'result') {
          if (obj.status === 'error' || obj.is_error === true || (typeof obj.error === 'string' && obj.error.length > 0)) {
            const errText = typeof obj.error === 'string' && obj.error.length > 0
              ? obj.error
              : typeof obj.message === 'string' && obj.message.length > 0
                ? obj.message
                : entry.channel.stderr || 'Antigravity CLI returned an error.'
            throw classifyCliError(options.providerId, model, errText, options.onSignedOut)
          }
          if (!sawAnyText && typeof obj.response === 'string' && obj.response.length > 0) {
            sawAnyText = true
            for (const ev of parser.push(obj.response)) yield ev
          }
          for (const ev of parser.flush()) yield ev

          const rawUsage = obj.usage as Record<string, unknown> | undefined
          if (rawUsage !== undefined) {
            const cumIn = toNum(rawUsage.input_tokens ?? rawUsage.prompt_tokens)
            const cumOut = toNum(rawUsage.output_tokens ?? rawUsage.completion_tokens)
            const cumCacheRead = toNum(rawUsage.cache_read_input_tokens ?? rawUsage.cached_input_tokens)
            const cumCacheWrite = toNum(rawUsage.cache_creation_input_tokens)
            // Antigravity stream-json reports cumulative session usage; emit per-turn deltas.
            const deltaIn = Math.max(0, cumIn - entry.cumulativeUsage.input)
            const deltaOut = Math.max(0, cumOut - entry.cumulativeUsage.output)
            const deltaCacheRead = Math.max(0, cumCacheRead - entry.cumulativeUsage.cacheRead)
            const deltaCacheWrite = Math.max(0, cumCacheWrite - entry.cumulativeUsage.cacheWrite)
            entry.cumulativeUsage = {
              input: Math.max(entry.cumulativeUsage.input, cumIn),
              output: Math.max(entry.cumulativeUsage.output, cumOut),
              cacheRead: Math.max(entry.cumulativeUsage.cacheRead, cumCacheRead),
              cacheWrite: Math.max(entry.cumulativeUsage.cacheWrite, cumCacheWrite),
            }
            yield {
              type: 'usage',
              usage: {
                inputTokens: deltaIn,
                outputTokens: deltaOut,
                cacheReadTokens: deltaCacheRead,
                ...(deltaCacheWrite > 0 ? { cacheWriteTokens: deltaCacheWrite } : {}),
              },
            }
          }
          entry.lastMessages = req.messages.slice()
          completedCleanly = true
          yield {
            type: 'done',
            stopReason: parser.emittedToolCalls > 0 ? 'tool_use' : 'stop',
            routeUsed: req.route,
          }
          break
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('timed out')) {
        throw new LlmHttpError(options.providerId, model, 408, error.message)
      }
      throw error
    } finally {
      req.signal?.removeEventListener('abort', onAbort)
      if (completedCleanly && isPooled && !closed && !entry.channel.isClosed) {
        entry.inUse = false
        scheduleIdle(entry)
      } else {
        disposeWarm(entry)
      }
    }
  }

  const driver: StreamDriver = async function* (endpoint, req) {
    if (req.mayDispatch?.() === false) {
      throw new LlmAnswerError('declined', 'The model selection changed before this request was sent.')
    }
    if (options.vendor === 'claude') {
      yield* runClaude(endpoint, req)
      return
    }
    if (options.vendor === 'codex') {
      yield* runCodex(endpoint, req)
      return
    }
    yield* runAntigravity(endpoint, req)
  }

  return {
    driver,
    close(): void {
      closed = true
      for (const entry of warmPool.values()) disposeWarm(entry)
      warmPool.clear()
      codexThreads.clear()
    },
  }
}
