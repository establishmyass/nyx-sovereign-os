/**
 * AGENTCAP (NeurIPS 2026) — Cryptographically signed, monotonically attenuated
 * Capability Tokens for sub-bot and background worker delegation (<0.2ms verification).
 * @module @nyx-os/sentinel/agentcap
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { posix } from 'node:path'

export interface CapabilityScope {
  /** Explicit tool names allowed (empty/undefined means inherit or deny-by-default depending on root). */
  readonly allowedTools: readonly string[]
  /** Tool names unconditionally forbidden regardless of allowedTools. */
  readonly deniedTools?: readonly string[]
  /** Optional workspace path prefixes this holder may touch. */
  readonly pathPrefixes?: readonly string[]
  /** Optional outbound hostnames this holder may contact. */
  readonly allowedHosts?: readonly string[]
  /** Maximum tool invocations permitted under this token. */
  readonly maxCalls?: number
  /** Whether the holder may mint further attenuated child tokens. */
  readonly canDelegate?: boolean
}

export interface CapabilityToken {
  readonly tokenId: string
  readonly parentTokenId?: string
  readonly subjectBotId: string
  readonly issuerBotId: string
  readonly scope: CapabilityScope
  readonly issuedAt: number
  readonly expiresAt: number
  readonly signature: string
}

export interface CapabilityCheckRequest {
  readonly toolName: string
  readonly requesterBotId?: string
  readonly path?: string
  readonly host?: string
  readonly callCountSoFar?: number
  readonly now?: number
}

export interface CapabilityCheckResult {
  readonly allowed: boolean
  readonly reason?: string
}

const HEX_SHA256 = /^[0-9a-f]{64}$/

function assertSigningSecret(signingSecret: string): void {
  if (typeof signingSecret !== 'string' || signingSecret.trim().length === 0) {
    throw new Error('Capability token signing secret must be a non-empty string.')
  }
}

function assertFiniteNumber(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Capability ${label} must be a finite number.`)
  }
  return value
}

function assertMaxCalls(value: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Capability maxCalls must be a non-negative safe integer.')
  }
  return value
}

function assertTtlMs(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('Capability ttlMs must be a positive finite number.')
  }
  return Math.max(1_000, Math.floor(value))
}

function normalizePathPrefix(raw: string): string {
  const unix = raw.trim().replaceAll('\\', '/')
  if (unix.length === 0 || !unix.startsWith('/')) {
    throw new Error(`Capability pathPrefix must be a non-empty absolute path, got "${raw}".`)
  }
  const resolved = posix.resolve(unix)
  return resolved === '/' ? '/' : resolved.replace(/\/+$/, '')
}

function isPathWithinPrefix(candidatePath: string, prefix: string): boolean {
  const unixCandidate = candidatePath.trim().replaceAll('\\', '/')
  const unixPrefix = prefix.trim().replaceAll('\\', '/')
  if (!unixCandidate.startsWith('/') || !unixPrefix.startsWith('/')) return false
  const resolvedCandidate = posix.resolve(unixCandidate)
  const resolvedPrefix = posix.resolve(unixPrefix).replace(/\/+$/, '') || '/'
  if (resolvedPrefix === '/') return true
  return resolvedCandidate === resolvedPrefix || resolvedCandidate.startsWith(`${resolvedPrefix}/`)
}

function serializePayload(token: Omit<CapabilityToken, 'signature'>): string {
  return JSON.stringify({
    tokenId: token.tokenId,
    parentTokenId: token.parentTokenId ?? null,
    subjectBotId: token.subjectBotId,
    issuerBotId: token.issuerBotId,
    scope: {
      allowedTools: [...token.scope.allowedTools].sort(),
      deniedTools: [...(token.scope.deniedTools ?? [])].sort(),
      pathPrefixes: token.scope.pathPrefixes ? [...token.scope.pathPrefixes].sort() : null,
      allowedHosts: token.scope.allowedHosts ? [...token.scope.allowedHosts].sort() : null,
      maxCalls: token.scope.maxCalls ?? null,
      canDelegate: token.scope.canDelegate ?? false,
    },
    issuedAt: token.issuedAt,
    expiresAt: token.expiresAt,
  })
}

function sign(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex')
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/** Mint a root capability token for a bot or background worker. */
export function mintCapabilityToken(
  input: {
    readonly subjectBotId: string
    readonly issuerBotId: string
    readonly scope: CapabilityScope
    readonly ttlMs: number
    readonly now?: number
  },
  signingSecret: string,
): CapabilityToken {
  assertSigningSecret(signingSecret)
  const issuedAt = assertFiniteNumber(input.now ?? Date.now(), 'now')
  const ttlMs = assertTtlMs(input.ttlMs)
  const maxCalls = input.scope.maxCalls !== undefined ? assertMaxCalls(input.scope.maxCalls) : undefined
  const pathPrefixes = input.scope.pathPrefixes
    ? [...new Set(input.scope.pathPrefixes.map(normalizePathPrefix))]
    : undefined
  const base: Omit<CapabilityToken, 'signature'> = {
    tokenId: `cap_${randomUUID()}`,
    subjectBotId: input.subjectBotId,
    issuerBotId: input.issuerBotId,
    scope: {
      allowedTools: [...new Set(input.scope.allowedTools)],
      ...(input.scope.deniedTools ? { deniedTools: [...new Set(input.scope.deniedTools)] } : {}),
      ...(pathPrefixes !== undefined ? { pathPrefixes } : {}),
      ...(input.scope.allowedHosts ? { allowedHosts: [...new Set(input.scope.allowedHosts.map(h => h.trim().toLowerCase()).filter(Boolean))] } : {}),
      ...(maxCalls !== undefined ? { maxCalls } : {}),
      canDelegate: input.scope.canDelegate ?? false,
    },
    issuedAt,
    expiresAt: issuedAt + ttlMs,
  }
  return { ...base, signature: sign(signingSecret, serializePayload(base)) }
}

/** Verify cryptographic integrity and structure of a capability token. */
export function isCapabilityTokenSignatureValid(token: CapabilityToken, signingSecret: string): boolean {
  if (typeof signingSecret !== 'string' || signingSecret.trim().length === 0) return false
  if (typeof token !== 'object' || token === null) return false
  if (typeof token.signature !== 'string' || !HEX_SHA256.test(token.signature)) return false
  if (typeof token.tokenId !== 'string' || typeof token.subjectBotId !== 'string' || typeof token.issuerBotId !== 'string') return false
  if (token.parentTokenId !== undefined && typeof token.parentTokenId !== 'string') return false
  if (typeof token.issuedAt !== 'number' || !Number.isFinite(token.issuedAt)) return false
  if (typeof token.expiresAt !== 'number' || !Number.isFinite(token.expiresAt)) return false
  if (typeof token.scope !== 'object' || token.scope === null || !isStringArray(token.scope.allowedTools)) return false
  if (token.scope.deniedTools !== undefined && !isStringArray(token.scope.deniedTools)) return false
  if (token.scope.pathPrefixes !== undefined && !isStringArray(token.scope.pathPrefixes)) return false
  if (token.scope.allowedHosts !== undefined && !isStringArray(token.scope.allowedHosts)) return false
  if (token.scope.maxCalls !== undefined && (typeof token.scope.maxCalls !== 'number' || !Number.isSafeInteger(token.scope.maxCalls) || token.scope.maxCalls < 0)) {
    return false
  }
  const { signature, ...rest } = token
  const expected = sign(signingSecret, serializePayload(rest))
  const a = Buffer.from(signature, 'hex')
  const b = Buffer.from(expected, 'hex')
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b)
}

/**
 * Monotonically attenuate a parent token into a narrower child token.
 * Child permissions are strictly intersected with the parent — never widened.
 */
export function attenuateCapabilityToken(
  parent: CapabilityToken,
  child: {
    readonly subjectBotId: string
    readonly scope: Partial<CapabilityScope>
    readonly ttlMs?: number
    readonly now?: number
  },
  signingSecret: string,
): CapabilityToken {
  assertSigningSecret(signingSecret)
  if (!isCapabilityTokenSignatureValid(parent, signingSecret)) {
    throw new Error('Cannot attenuate an invalid capability token.')
  }
  if (parent.scope.canDelegate !== true) {
    throw new Error(`Capability token "${parent.tokenId}" does not permit delegation.`)
  }
  const now = assertFiniteNumber(child.now ?? Date.now(), 'now')
  if (now >= parent.expiresAt) {
    throw new Error(`Capability token "${parent.tokenId}" has expired.`)
  }

  const deniedTools = [...new Set([...(parent.scope.deniedTools ?? []), ...(child.scope.deniedTools ?? [])])]
  const deniedSet = new Set(deniedTools)

  const parentAllowed = new Set(parent.scope.allowedTools)
  const parentWildcard = parentAllowed.has('*')
  const allowedTools = child.scope.allowedTools
    ? [...new Set(
        parentWildcard
          ? child.scope.allowedTools.filter(t => !deniedSet.has(t))
          : child.scope.allowedTools.filter(t => parentAllowed.has(t) && !deniedSet.has(t)),
      )]
    : [...new Set(parent.scope.allowedTools.filter(t => !deniedSet.has(t)))]

  const parentPrefixes = parent.scope.pathPrefixes?.map(normalizePathPrefix)
  let pathPrefixes: string[] | undefined = parentPrefixes ? [...parentPrefixes] : undefined
  if (child.scope.pathPrefixes) {
    const normalizedChildPrefixes = [...new Set(child.scope.pathPrefixes.map(normalizePathPrefix))]
    pathPrefixes = parentPrefixes
      ? normalizedChildPrefixes.filter(cp => parentPrefixes.some(pp => isPathWithinPrefix(cp, pp)))
      : normalizedChildPrefixes
  }

  let allowedHosts: string[] | undefined = parent.scope.allowedHosts ? [...parent.scope.allowedHosts] : undefined
  if (child.scope.allowedHosts) {
    const childLower = [...new Set(child.scope.allowedHosts.map(h => h.trim().toLowerCase()).filter(Boolean))]
    allowedHosts = parent.scope.allowedHosts
      ? childLower.filter(ch => parent.scope.allowedHosts!.includes(ch))
      : childLower
  }

  const childMaxCalls = child.scope.maxCalls !== undefined ? assertMaxCalls(child.scope.maxCalls) : undefined
  const maxCalls = parent.scope.maxCalls !== undefined && childMaxCalls !== undefined
    ? Math.min(parent.scope.maxCalls, childMaxCalls)
    : (childMaxCalls ?? parent.scope.maxCalls)

  const requestedExpiry = child.ttlMs !== undefined ? now + assertTtlMs(child.ttlMs) : parent.expiresAt
  const expiresAt = Math.min(parent.expiresAt, requestedExpiry)

  const base: Omit<CapabilityToken, 'signature'> = {
    tokenId: `cap_${randomUUID()}`,
    parentTokenId: parent.tokenId,
    subjectBotId: child.subjectBotId,
    issuerBotId: parent.subjectBotId,
    scope: {
      allowedTools,
      ...(deniedTools.length > 0 ? { deniedTools } : {}),
      ...(pathPrefixes !== undefined ? { pathPrefixes } : {}),
      ...(allowedHosts !== undefined ? { allowedHosts } : {}),
      ...(maxCalls !== undefined ? { maxCalls } : {}),
      canDelegate: child.scope.canDelegate === true && parent.scope.canDelegate === true,
    },
    issuedAt: now,
    expiresAt,
  }
  return { ...base, signature: sign(signingSecret, serializePayload(base)) }
}

/** Verify whether a capability token authorizes a specific tool invocation. */
export function verifyCapabilityToken(
  token: CapabilityToken,
  request: CapabilityCheckRequest,
  signingSecret: string,
): CapabilityCheckResult {
  if (!isCapabilityTokenSignatureValid(token, signingSecret)) {
    return { allowed: false, reason: 'Invalid capability token signature.' }
  }
  if (request.requesterBotId !== undefined && request.requesterBotId !== token.subjectBotId) {
    return { allowed: false, reason: `Capability token belongs to "${token.subjectBotId}", not "${request.requesterBotId}".` }
  }
  const now = request.now ?? Date.now()
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    return { allowed: false, reason: 'Invalid capability verification timestamp.' }
  }
  if (now >= token.expiresAt) {
    return { allowed: false, reason: 'Capability token expired.' }
  }
  if (token.scope.maxCalls !== undefined) {
    const count = request.callCountSoFar ?? 0
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0 || count >= token.scope.maxCalls) {
      return { allowed: false, reason: `Capability call quota exceeded (${token.scope.maxCalls}).` }
    }
  }
  if (token.scope.deniedTools?.includes(request.toolName)) {
    return { allowed: false, reason: `Tool "${request.toolName}" is explicitly denied by capability token.` }
  }
  if (!token.scope.allowedTools.includes(request.toolName) && !token.scope.allowedTools.includes('*')) {
    return { allowed: false, reason: `Tool "${request.toolName}" is outside capability token scope.` }
  }
  if (request.path !== undefined && token.scope.pathPrefixes !== undefined) {
    const ok = token.scope.pathPrefixes.some(prefix => isPathWithinPrefix(request.path!, prefix))
    if (!ok) {
      return { allowed: false, reason: `Path "${request.path}" is outside capability token prefixes.` }
    }
  }
  if (request.host !== undefined && token.scope.allowedHosts !== undefined) {
    const host = request.host.trim().toLowerCase()
    if (!token.scope.allowedHosts.includes(host)) {
      return { allowed: false, reason: `Host "${host}" is outside capability token allowlist.` }
    }
  }
  return { allowed: true }
}
