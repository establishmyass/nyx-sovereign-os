/**
 * Linux Foundation Agent2Agent (A2A) Protocol v1.0.0 discovery card builder,
 * peer Agent Card fetcher, and JSON-RPC 2.0 `SendMessage` client for Sovereign Mesh.
 * @module @nyx-os/mesh/a2a
 */

import { randomUUID } from 'node:crypto'
import { redactSecrets } from '@nyx-os/sentinel'
import { MeshError } from './dispatch.ts'

/** Single capability skill advertised in an A2A v1.0.0 Agent Card. */
export interface A2ASkill {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly tags: readonly string[]
}

/** Transport binding interface declared inside an A2A v1.0.0 Agent Card. */
export interface A2AInterface {
  readonly url: string
  readonly protocolBinding: 'JSONRPC' | 'HTTP+JSON'
  readonly protocolVersion: string
}

/** Spec-aligned Linux Foundation A2A Protocol v1.0.0 Agent Card. */
export interface A2AAgentCard {
  readonly protocolVersion: '1.0.0'
  readonly name: string
  readonly description: string
  readonly version: string
  readonly supportedInterfaces: readonly A2AInterface[]
  readonly capabilities: {
    readonly streaming: boolean
    readonly pushNotifications: boolean
    readonly extendedAgentCard: boolean
  }
  readonly defaultInputModes: readonly string[]
  readonly defaultOutputModes: readonly string[]
  readonly skills: readonly A2ASkill[]
}

/** Input accepted when delegating a task to a remote A2A v1.0.0 peer agent. */
export interface A2ADelegateInput {
  readonly rpcUrl: string
  readonly messageText: string
  readonly secretRef?: string | undefined
}

/** Normalized outcome returned from a remote A2A v1.0.0 `SendMessage` call. */
export interface A2ADelegateResult {
  readonly ok: boolean
  readonly status: number
  readonly taskId: string
  readonly output: string
  readonly truncated: boolean
}

function assertHttpUrl(rawUrl: string, label: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch (error) {
    throw new MeshError(
      `Invalid ${label} "${rawUrl}": ${error instanceof Error ? error.message : String(error)}`,
      'MESH_INVALID_ENDPOINT',
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new MeshError(
      `Disallowed ${label} protocol "${parsed.protocol}". Only http: and https: are allowed.`,
      'MESH_INVALID_ENDPOINT',
    )
  }
  return parsed
}

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, truncated: false }
  return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true }
}

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = redactSecrets(text)
  for (const secret of secrets) {
    if (secret.length >= 4) {
      out = out.replaceAll(secret, '[REDACTED]')
    }
  }
  return out
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  const onAbort = (): void => { controller.abort() }
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) controller.abort()
    else externalSignal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Build this Sovereign instance's A2A Protocol v1.0.0 Agent Card.
 * @param options - agent display name and base HTTP(S) endpoint URL.
 * @returns spec-compliant {@link A2AAgentCard}.
 */
export function buildSovereignAgentCard(options: {
  readonly agentName: string
  readonly baseUrl: string
}): A2AAgentCard {
  const normalizedBase = options.baseUrl.replace(/\/+$/, '')
  return {
    protocolVersion: '1.0.0',
    name: options.agentName.trim() || 'Nyx',
    description: 'Independent sovereign personal AI agent OS powered by @nyx-os/kernel.',
    version: '1.0.0',
    supportedInterfaces: [
      {
        url: `${normalizedBase}/a2a/jsonrpc`,
        protocolBinding: 'JSONRPC',
        protocolVersion: '1.0',
      },
    ],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
    },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: [
      {
        id: 'autonomous-missions',
        name: 'Autonomous Missions',
        description: 'Plan, execute, verify, and report multi-stage engineering and operations missions.',
        tags: ['missions', 'autonomy', 'ops'],
      },
      {
        id: 'cross-device-mesh',
        name: 'Cross-Device & IoT Mesh',
        description: 'Coordinate SSH/Tailscale peers, webhooks, and Home Assistant smart-home devices.',
        tags: ['ssh', 'tailscale', 'iot'],
      },
      {
        id: 'research-and-code',
        name: 'Research & Engineering',
        description: 'Deep code analysis, security auditing, and self-evolving forged tool workflows.',
        tags: ['code', 'security', 'research'],
      },
    ],
  }
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function parseRemoteAgentCard(parsed: unknown): A2AAgentCard {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new MeshError('Remote A2A Agent Card must be a JSON object.', 'MESH_A2A_INVALID_CARD')
  }
  const obj = parsed as Record<string, unknown>
  const name = typeof obj.name === 'string' && obj.name.trim().length > 0 ? obj.name.trim() : ''
  if (name.length === 0) {
    throw new MeshError('Remote A2A Agent Card is missing a non-empty "name".', 'MESH_A2A_INVALID_CARD')
  }
  const rawSkills = Array.isArray(obj.skills) ? obj.skills : []
  const skills: A2ASkill[] = rawSkills
    .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
    .map(entry => ({
      id: typeof entry.id === 'string' ? entry.id : 'skill',
      name: typeof entry.name === 'string' ? entry.name : 'Skill',
      description: typeof entry.description === 'string' ? entry.description : '',
      tags: asStringArray(entry.tags),
    }))
  const rawIfaces = Array.isArray(obj.supportedInterfaces) ? obj.supportedInterfaces : []
  const supportedInterfaces: A2AInterface[] = rawIfaces
    .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
    .filter(entry => typeof entry.url === 'string' && entry.url.length > 0)
    .map(entry => ({
      url: String(entry.url),
      protocolBinding: entry.protocolBinding === 'HTTP+JSON' ? 'HTTP+JSON' : 'JSONRPC',
      protocolVersion: typeof entry.protocolVersion === 'string' ? entry.protocolVersion : '1.0',
    }))
  if (skills.length === 0 && supportedInterfaces.length === 0) {
    throw new MeshError(
      'Remote A2A Agent Card must declare at least one skill or supported interface.',
      'MESH_A2A_INVALID_CARD',
    )
  }
  const caps = typeof obj.capabilities === 'object' && obj.capabilities !== null
    ? obj.capabilities as Record<string, unknown>
    : {}
  return {
    protocolVersion: '1.0.0',
    name,
    description: typeof obj.description === 'string' ? obj.description : '',
    version: typeof obj.version === 'string' ? obj.version : '1.0.0',
    supportedInterfaces,
    capabilities: {
      streaming: caps.streaming === true,
      pushNotifications: caps.pushNotifications === true,
      extendedAgentCard: caps.extendedAgentCard === true,
    },
    defaultInputModes: asStringArray(obj.defaultInputModes),
    defaultOutputModes: asStringArray(obj.defaultOutputModes),
    skills,
  }
}

/**
 * Fetch and validate a remote peer's A2A Protocol v1.0.0 Agent Card.
 * @param peerOriginOrCardUrl - peer origin or direct `.json` Agent Card URL.
 * @param options - timeout, byte cap, and optional abort signal.
 * @returns validated {@link A2AAgentCard}.
 */
export async function discoverA2APeer(
  peerOriginOrCardUrl: string,
  options: {
    readonly timeoutMs: number
    readonly maxResponseBytes: number
    readonly signal?: AbortSignal | undefined
  },
): Promise<A2AAgentCard> {
  const parsed = assertHttpUrl(peerOriginOrCardUrl, 'A2A peer URL')
  const cardUrl = parsed.pathname.endsWith('.json')
    ? parsed.toString()
    : `${parsed.origin}/.well-known/agent-card.json`
  const res = await fetchWithTimeout(
    cardUrl,
    { method: 'GET', headers: { accept: 'application/json' } },
    options.timeoutMs,
    options.signal,
  )
  if (!res.ok) {
    throw new MeshError(`A2A discovery failed at "${cardUrl}" with HTTP ${res.status}.`, 'MESH_A2A_DISCOVERY_FAILED')
  }
  const raw = await res.text()
  const bounded = truncateUtf8Bytes(raw, Math.max(options.maxResponseBytes, 4096))
  let json: unknown
  try {
    json = JSON.parse(bounded.text)
  } catch (error) {
    throw new MeshError(
      `Invalid JSON from A2A card "${cardUrl}": ${error instanceof Error ? error.message : String(error)}`,
      'MESH_A2A_INVALID_CARD',
    )
  }
  return parseRemoteAgentCard(json)
}

function extractTaskId(parsed: unknown): string {
  if (typeof parsed !== 'object' || parsed === null) return ''
  const obj = parsed as Record<string, unknown>
  const result = obj.result
  if (typeof result !== 'object' || result === null) return ''
  const resObj = result as Record<string, unknown>
  if (typeof resObj.id === 'string') return resObj.id
  const task = resObj.task
  if (typeof task === 'object' && task !== null) {
    const taskId = (task as Record<string, unknown>).id
    if (typeof taskId === 'string') return taskId
  }
  return ''
}

/**
 * Send a JSON-RPC 2.0 `SendMessage` task request to an A2A Protocol v1.0.0 peer agent.
 * Redacts any bearer token and credential patterns from the returned response body.
 * @param input - target RPC URL, message payload, optional bearer token, and bounds.
 * @returns normalized {@link A2ADelegateResult}.
 */
export async function sendA2AMessage(input: {
  readonly rpcUrl: string
  readonly messageText: string
  readonly bearerToken?: string | undefined
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly signal?: AbortSignal | undefined
}): Promise<A2ADelegateResult> {
  const parsedUrl = assertHttpUrl(input.rpcUrl, 'A2A RPC URL')
  const trimmedText = input.messageText.trim()
  if (trimmedText.length === 0) {
    throw new MeshError('A2A delegation requires non-empty messageText.', 'MESH_INVALID_INPUT')
  }
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  }
  const usedSecrets: string[] = []
  if (input.bearerToken !== undefined && input.bearerToken.trim().length > 0) {
    const token = input.bearerToken.trim()
    usedSecrets.push(token)
    headers.authorization = `Bearer ${token}`
  }
  const rpcBody = JSON.stringify({
    jsonrpc: '2.0',
    id: `req_${randomUUID()}`,
    method: 'SendMessage',
    params: {
      message: {
        role: 'ROLE_USER',
        messageId: `msg_${randomUUID()}`,
        parts: [{ text: trimmedText }],
      },
    },
  })
  try {
    const res = await fetchWithTimeout(
      parsedUrl.toString(),
      { method: 'POST', headers, body: rpcBody },
      input.timeoutMs,
      input.signal,
    )
    const raw = await res.text()
    let taskId = ''
    let ok = res.ok
    try {
      const parsed: unknown = JSON.parse(raw)
      taskId = extractTaskId(parsed)
      if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
        ok = false
      }
    } catch (error) {
      void error
    }
    const bounded = truncateUtf8Bytes(scrubSecrets(raw, usedSecrets), input.maxResponseBytes)
    return {
      ok,
      status: res.status,
      taskId,
      output: bounded.text,
      truncated: bounded.truncated,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      status: 0,
      taskId: '',
      output: scrubSecrets(message, usedSecrets),
      truncated: false,
    }
  }
}
