/**
 * Zero-dependency JSON-RPC 2.0 MCP (Model Context Protocol) client supporting
 * `stdio` and Streamable `http` transports with Vault `{{secret:NAME}}` resolution.
 * @module @nyx-os/forge/mcp
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export type McpTransportKind = 'stdio' | 'http'

export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

export interface McpServerConfig {
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
}

export interface McpServerRecord {
  readonly name: string
  readonly transport: McpTransportKind
  readonly config: McpServerConfig
  readonly enabled: boolean
  readonly tools: readonly McpToolDescriptor[]
  readonly lastSyncAt: number
  readonly lastError: string
}

export const MCP_PROTOCOL_VERSION = '2025-06-18'
const SECRET_REF_RE = /\{\{secret:([A-Z0-9_]+)\}\}/g

export function resolveSecretRefs(
  template: string,
  resolveSecret: (name: string) => string | undefined,
): string {
  return template.replace(SECRET_REF_RE, (_m, varName: string) => resolveSecret(varName) ?? '')
}

function parseJsonRpcResponse(text: string): { result?: unknown; error?: { message?: string; code?: number } } {
  const trimmed = text.trim()
  if (trimmed.length === 0) return {}
  // Streamable HTTP may return SSE (`data: {...}`) framing.
  if (trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const lines = trimmed.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = (lines[i] ?? '').trim()
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim()
        if (payload.length > 0 && payload !== '[DONE]') {
          return JSON.parse(payload) as { result?: unknown; error?: { message?: string; code?: number } }
        }
      }
    }
    return {}
  }
  return JSON.parse(trimmed) as { result?: unknown; error?: { message?: string; code?: number } }
}

function normalizeTools(raw: unknown): McpToolDescriptor[] {
  const obj = typeof raw === 'object' && raw !== null ? raw as { tools?: unknown[] } : {}
  const list = Array.isArray(obj.tools) ? obj.tools : []
  const out: McpToolDescriptor[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (name.length === 0) continue
    const description = typeof rec.description === 'string' ? rec.description : `MCP tool ${name}`
    const inputSchema = typeof rec.inputSchema === 'object' && rec.inputSchema !== null && !Array.isArray(rec.inputSchema)
      ? rec.inputSchema as Readonly<Record<string, unknown>>
      : { type: 'object', properties: {} }
    out.push({ name, description, inputSchema })
  }
  return out
}

async function rpcHttp(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> | undefined,
  id: number | null,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<unknown> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    ...(id === null ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  })
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`MCP HTTP ${res.status} on "${method}": ${errText.slice(0, 240)}`)
  }
  if (id === null) return null
  const text = await res.text()
  const parsed = parseJsonRpcResponse(text)
  if (parsed.error !== undefined) {
    throw new Error(`MCP RPC error (${parsed.error.code ?? -1}): ${parsed.error.message ?? 'unknown'}`)
  }
  return parsed.result
}

async function withStdioSession<T>(
  config: McpServerConfig,
  resolveSecret: (name: string) => string | undefined,
  fn: (call: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => Promise<T>,
): Promise<T> {
  const command = config.command?.trim() ?? ''
  if (command.length === 0) {
    throw new Error('MCP stdio transport requires config.command.')
  }
  const timeoutMs = Math.max(1000, Math.min(60_000, config.timeoutMs ?? 15_000))
  const extraEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(config.env ?? {})) {
    extraEnv[k] = resolveSecretRefs(v, resolveSecret)
  }
  const child = spawn(command, [...(config.args ?? [])], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv },
  })
  const rl = createInterface({ input: child.stdout })
  const waiters = new Map<number, {
    resolve: (v: unknown) => void
    reject: (e: Error) => void
  }>()
  let seq = 0

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    try {
      const msg = JSON.parse(trimmed) as { id?: number; result?: unknown; error?: { code?: number; message?: string } }
      if (typeof msg.id === 'number') {
        const w = waiters.get(msg.id)
        if (w !== undefined) {
          waiters.delete(msg.id)
          if (msg.error !== undefined) {
            w.reject(new Error(`MCP stdio error (${msg.error.code ?? -1}): ${msg.error.message ?? 'unknown'}`))
          } else {
            w.resolve(msg.result)
          }
        }
      }
    } catch {
      // Ignore non-JSON diagnostic lines on stdout.
    }
  })

  child.on('exit', () => {
    for (const w of waiters.values()) {
      w.reject(new Error('MCP stdio process exited before responding.'))
    }
    waiters.clear()
  })

  const call = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    const id = ++seq
    const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id)
        reject(new Error(`MCP stdio "${method}" timed out after ${timeoutMs}ms.`))
      }, timeoutMs)
      timer.unref?.()
      waiters.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      child.stdin.write(line)
    })
  }

  try {
    await call('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'nyx-os', version: '2.0.0' },
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    return await fn(call)
  } finally {
    rl.close()
    child.kill('SIGTERM')
  }
}

export async function listMcpServerTools(
  transport: McpTransportKind,
  config: McpServerConfig,
  resolveSecret: (name: string) => string | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<McpToolDescriptor[]> {
  if (transport === 'http') {
    const url = config.url?.trim() ?? ''
    if (url.length === 0) throw new Error('MCP http transport requires config.url.')
    const timeoutMs = Math.max(1000, Math.min(60_000, config.timeoutMs ?? 15_000))
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(config.headers ?? {})) {
      headers[k] = resolveSecretRefs(v, resolveSecret)
    }
    await rpcHttp(url, headers, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'nyx-os', version: '2.0.0' },
    }, 1, timeoutMs, fetchFn)
    const listed = await rpcHttp(url, headers, 'tools/list', {}, 2, timeoutMs, fetchFn)
    return normalizeTools(listed)
  }
  return withStdioSession(config, resolveSecret, async (call) => {
    const listed = await call('tools/list', {})
    return normalizeTools(listed)
  })
}

export async function callMcpServerTool(
  transport: McpTransportKind,
  config: McpServerConfig,
  toolName: string,
  args: Record<string, unknown>,
  resolveSecret: (name: string) => string | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<unknown> {
  if (transport === 'http') {
    const url = config.url?.trim() ?? ''
    if (url.length === 0) throw new Error('MCP http transport requires config.url.')
    const timeoutMs = Math.max(1000, Math.min(60_000, config.timeoutMs ?? 15_000))
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(config.headers ?? {})) {
      headers[k] = resolveSecretRefs(v, resolveSecret)
    }
    return rpcHttp(url, headers, 'tools/call', { name: toolName, arguments: args }, 3, timeoutMs, fetchFn)
  }
  return withStdioSession(config, resolveSecret, async call => call('tools/call', { name: toolName, arguments: args }))
}

export function sanitizeMcpSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'srv'
}
