/**
 * Safe SSH remote dispatch, HMAC-signed webhook device dispatch, and constant-time
 * heartbeat verification for Sovereign Mesh.
 * @module @nyx-os/mesh/dispatch
 */

import { execFile } from 'node:child_process'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { NyxError } from '@nyx-os/kernel'
import { matchCatastrophicBlock, redactSecrets } from '@nyx-os/sentinel'
import type { MeshDispatchResult, MeshNodeRecord } from './types.ts'

const execFileAsync = promisify(execFile)

/**
 * Strict `[user@]host[:port]` grammar preventing SSH option smuggling (cannot start with `-`).
 */
export const SSH_ENDPOINT_PATTERN = /^(?:[a-zA-Z0-9_][a-zA-Z0-9._-]*@)?[a-zA-Z0-9][a-zA-Z0-9._-]*(?::(\d{1,5}))?$/

/** Raised on invalid device IDs, endpoints, protocols, or unsafe dispatch inputs. */
export class MeshError extends NyxError {
  constructor(message: string, code: string = 'MESH_ERROR') {
    super(message, code)
  }
}

/** Secret resolver callback mapping a credential ref name to its runtime value. */
export type MeshSecretResolver = (name: string) => Promise<string | undefined>

/** Runtime bounds shared by outbound mesh dispatch calls. */
export interface MeshDispatchOptions {
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly resolveSecret: MeshSecretResolver
  readonly signal?: AbortSignal | undefined
}

/** Parsed SSH destination and optional numeric port. */
export interface ParsedSshEndpoint {
  readonly target: string
  readonly port?: number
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

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.byteLength !== bufB.byteLength) return false
  return timingSafeEqual(bufA, bufB)
}

/**
 * Compute lowercase hex HMAC-SHA256 digest over raw bytes.
 * @param secret - shared signing secret.
 * @param rawBody - exact bytes signed.
 * @returns lowercase hex HMAC-SHA256 digest.
 */
export function computeMeshSignature(secret: string, rawBody: Buffer): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex')
}

/**
 * Verify an inbound mesh heartbeat request via constant-time HMAC-SHA256 (`x-sovereign-signature`)
 * or `Authorization: Bearer <secret>`. Fails closed when no secret is configured.
 * @param secret - configured shared secret; empty or undefined denies all requests.
 * @param rawBody - exact request body bytes.
 * @param signatureHeader - optional `x-sovereign-signature` header.
 * @param authHeader - optional `authorization` header.
 * @returns `true` only when verified.
 */
export function verifyMeshHeartbeatAuth(
  secret: string | undefined,
  rawBody: Buffer,
  signatureHeader: string | undefined,
  authHeader: string | undefined,
): boolean {
  if (secret === undefined || secret.length === 0) return false
  if (signatureHeader !== undefined && signatureHeader.trim().length > 0) {
    const provided = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase()
    const expected = computeMeshSignature(secret, rawBody)
    return safeEqualUtf8(provided, expected)
  }
  if (authHeader !== undefined && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim()
    return token.length > 0 && safeEqualUtf8(token, secret)
  }
  return false
}

/**
 * Validate and split an SSH endpoint (`[user@]host[:port]`), rejecting option injection.
 * @param endpoint - candidate SSH endpoint string.
 * @returns normalized target host and optional port.
 */
export function parseSshEndpoint(endpoint: string): ParsedSshEndpoint {
  const trimmed = endpoint.trim()
  const match = SSH_ENDPOINT_PATTERN.exec(trimmed)
  if (match === null) {
    throw new MeshError(
      `Invalid SSH endpoint "${trimmed}". Expected [user@]host[:port] without leading dashes or shell metacharacters.`,
      'MESH_INVALID_SSH_ENDPOINT',
    )
  }
  const portText = match[1]
  if (portText !== undefined) {
    const port = Number.parseInt(portText, 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new MeshError(`Invalid SSH port "${portText}". Must be 1..65535.`, 'MESH_INVALID_SSH_ENDPOINT')
    }
    const target = trimmed.slice(0, -(portText.length + 1))
    return { target, port }
  }
  return { target: trimmed }
}

/**
 * Dispatch a remote shell command to an `ssh` or `tailscale-peer` node under Sentinel blocking.
 * @param node - target registered device node.
 * @param command - shell command to execute remotely.
 * @param options - timeout, response cap, and abort signal.
 * @returns normalized dispatch result.
 */
export async function dispatchSshCommand(
  node: MeshNodeRecord,
  command: string,
  options: MeshDispatchOptions,
): Promise<MeshDispatchResult> {
  const trimmed = command.trim()
  if (trimmed.length === 0) {
    throw new MeshError('SSH dispatch requires a non-empty command.', 'MESH_INVALID_INPUT')
  }
  const parsed = parseSshEndpoint(node.endpoint)
  const blocked = matchCatastrophicBlock('bash', trimmed)
  if (blocked !== undefined) {
    throw new MeshError(`Remote command blocked by Sentinel guard: ${blocked}`, 'MESH_COMMAND_BLOCKED')
  }
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'StrictHostKeyChecking=accept-new',
    ...(parsed.port === undefined ? [] : ['-p', String(parsed.port)]),
    '--',
    parsed.target,
    trimmed,
  ]
  try {
    const { stdout, stderr } = await execFileAsync('ssh', args, {
      timeout: options.timeoutMs,
      maxBuffer: Math.max(options.maxResponseBytes * 2, 65536),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const combined = stderr.length > 0 ? `${stdout}\n${stderr}`.trim() : stdout.trim()
    const bounded = truncateUtf8Bytes(redactSecrets(combined), options.maxResponseBytes)
    return { ok: true, nodeId: node.id, kind: node.kind, status: 0, output: bounded.text, truncated: bounded.truncated }
  } catch (error) {
    const execErr = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown }
    const status = typeof execErr.code === 'number' ? execErr.code : 1
    const stdout = typeof execErr.stdout === 'string' ? execErr.stdout : ''
    const stderr = typeof execErr.stderr === 'string' ? execErr.stderr : ''
    const fallback = typeof execErr.message === 'string' ? execErr.message : String(error)
    const text = [stdout, stderr].filter(part => part.length > 0).join('\n').trim() || fallback
    const bounded = truncateUtf8Bytes(redactSecrets(text), options.maxResponseBytes)
    return { ok: false, nodeId: node.id, kind: node.kind, status, output: bounded.text, truncated: bounded.truncated }
  }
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
 * Dispatch a JSON action to a `webhook-device` or `iot-hub` node with optional Bearer + HMAC signing.
 * @param node - target registered node.
 * @param action - semantic action name sent to the device.
 * @param payload - optional action payload map.
 * @param options - timeout, byte cap, secret resolver, and abort signal.
 * @returns normalized dispatch result.
 */
export async function dispatchWebhookDevice(
  node: MeshNodeRecord,
  action: string,
  payload: Readonly<Record<string, unknown>>,
  options: MeshDispatchOptions,
): Promise<MeshDispatchResult> {
  let parsed: URL
  try {
    parsed = new URL(node.endpoint)
  } catch (error) {
    throw new MeshError(
      `Invalid webhook device URL "${node.endpoint}": ${error instanceof Error ? error.message : String(error)}`,
      'MESH_INVALID_ENDPOINT',
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new MeshError(`Disallowed device URL protocol "${parsed.protocol}". Only http: and https: are allowed.`, 'MESH_INVALID_ENDPOINT')
  }

  const bodyText = JSON.stringify({
    nodeId: node.id,
    action: action.trim() || 'ping',
    payload,
    timestamp: Date.now(),
  })
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  }
  const usedSecrets: string[] = []
  if (node.secretRef.length > 0) {
    const secret = await options.resolveSecret(node.secretRef)
    if (secret !== undefined && secret.length > 0) {
      usedSecrets.push(secret)
      headers.authorization = `Bearer ${secret}`
      headers['x-sovereign-signature'] = `sha256=${computeMeshSignature(secret, Buffer.from(bodyText, 'utf8'))}`
    }
  }

  try {
    const res = await fetchWithTimeout(parsed.toString(), { method: 'POST', headers, body: bodyText, redirect: 'manual' }, options.timeoutMs, options.signal)
    const raw = await res.text()
    const bounded = truncateUtf8Bytes(scrubSecrets(raw, usedSecrets), options.maxResponseBytes)
    return {
      ok: res.ok,
      nodeId: node.id,
      kind: node.kind,
      status: res.status,
      output: bounded.text,
      truncated: bounded.truncated,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      nodeId: node.id,
      kind: node.kind,
      status: 0,
      output: scrubSecrets(message, usedSecrets),
      truncated: false,
    }
  }
}
