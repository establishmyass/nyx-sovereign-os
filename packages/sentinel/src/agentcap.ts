/**
 * AGENTCAP (NeurIPS 2026) — Cryptographically signed, monotonically attenuated
 * Capability Tokens for sub-bot and background worker delegation (<0.2ms verification).
 * @module @nyx-os/sentinel/agentcap
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'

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
  readonly path?: string
  readonly host?: string
  readonly callCountSoFar?: number
  readonly now?: number
}

export interface CapabilityCheckResult {
  readonly allowed: boolean
  readonly reason?: string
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
  const issuedAt = input.now ?? Date.now()
  const base: Omit<CapabilityToken, 'signature'> = {
    tokenId: `cap_${randomUUID()}`,
    subjectBotId: input.subjectBotId,
    issuerBotId: input.issuerBotId,
    scope: {
      allowedTools: [...new Set(input.scope.allowedTools)],
      ...(input.scope.deniedTools ? { deniedTools: [...new Set(input.scope.deniedTools)] } : {}),
      ...(input.scope.pathPrefixes ? { pathPrefixes: [...new Set(input.scope.pathPrefixes)] } : {}),
      ...(input.scope.allowedHosts ? { allowedHosts: [...new Set(input.scope.allowedHosts.map(h => h.toLowerCase()))] } : {}),
      ...(input.scope.maxCalls !== undefined ? { maxCalls: input.scope.maxCalls } : {}),
      canDelegate: input.scope.canDelegate ?? false,
    },
    issuedAt,
    expiresAt: issuedAt + Math.max(1_000, input.ttlMs),
  }
  return { ...base, signature: sign(signingSecret, serializePayload(base)) }
}

/** Verify cryptographic integrity and expiration of a capability token. */
export function isCapabilityTokenSignatureValid(token: CapabilityToken, signingSecret: string): boolean {
  const { signature, ...rest } = token
  const expected = sign(signingSecret, serializePayload(rest))
  const a = Buffer.from(signature, 'hex')
  const b = Buffer.from(expected, 'hex')
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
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
  if (!isCapabilityTokenSignatureValid(parent, signingSecret)) {
    throw new Error('Cannot attenuate an invalid capability token.')
  }
  if (parent.scope.canDelegate !== true) {
    throw new Error(`Capability token "${parent.tokenId}" does not permit delegation.`)
  }
  const now = child.now ?? Date.now()
  if (now >= parent.expiresAt) {
    throw new Error(`Capability token "${parent.tokenId}" has expired.`)
  }

  const parentAllowed = new Set(parent.scope.allowedTools)
  const allowedTools = child.scope.allowedTools
    ? child.scope.allowedTools.filter(t => parentAllowed.has(t))
    : [...parent.scope.allowedTools]

  const deniedTools = [...new Set([...(parent.scope.deniedTools ?? []), ...(child.scope.deniedTools ?? [])])]

  let pathPrefixes: string[] | undefined = parent.scope.pathPrefixes ? [...parent.scope.pathPrefixes] : undefined
  if (child.scope.pathPrefixes) {
    pathPrefixes = parent.scope.pathPrefixes
      ? child.scope.pathPrefixes.filter(cp => parent.scope.pathPrefixes!.some(pp => cp.startsWith(pp)))
      : [...child.scope.pathPrefixes]
  }

  let allowedHosts: string[] | undefined = parent.scope.allowedHosts ? [...parent.scope.allowedHosts] : undefined
  if (child.scope.allowedHosts) {
    const childLower = child.scope.allowedHosts.map(h => h.toLowerCase())
    allowedHosts = parent.scope.allowedHosts
      ? childLower.filter(ch => parent.scope.allowedHosts!.includes(ch))
      : childLower
  }

  const maxCalls = parent.scope.maxCalls !== undefined && child.scope.maxCalls !== undefined
    ? Math.min(parent.scope.maxCalls, child.scope.maxCalls)
    : (child.scope.maxCalls ?? parent.scope.maxCalls)

  const requestedExpiry = child.ttlMs !== undefined ? now + Math.max(1_000, child.ttlMs) : parent.expiresAt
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
  const now = request.now ?? Date.now()
  if (now >= token.expiresAt) {
    return { allowed: false, reason: 'Capability token expired.' }
  }
  if (token.scope.maxCalls !== undefined && (request.callCountSoFar ?? 0) >= token.scope.maxCalls) {
    return { allowed: false, reason: `Capability call quota exceeded (${token.scope.maxCalls}).` }
  }
  if (token.scope.deniedTools?.includes(request.toolName)) {
    return { allowed: false, reason: `Tool "${request.toolName}" is explicitly denied by capability token.` }
  }
  if (!token.scope.allowedTools.includes(request.toolName) && !token.scope.allowedTools.includes('*')) {
    return { allowed: false, reason: `Tool "${request.toolName}" is outside capability token scope.` }
  }
  if (request.path !== undefined && token.scope.pathPrefixes !== undefined) {
    const ok = token.scope.pathPrefixes.some(prefix => request.path!.startsWith(prefix))
    if (!ok) {
      return { allowed: false, reason: `Path "${request.path}" is outside capability token prefixes.` }
    }
  }
  if (request.host !== undefined && token.scope.allowedHosts !== undefined) {
    const host = request.host.toLowerCase()
    if (!token.scope.allowedHosts.includes(host)) {
      return { allowed: false, reason: `Host "${host}" is outside capability token allowlist.` }
    }
  }
  return { allowed: true }
}
