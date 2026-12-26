/**
 * Host-side Egress Secrets Proxy: injects Vault secrets into allowlisted outbound
 * HTTP requests on the host so raw credentials never enter sandboxed child processes.
 * @module @nyx-os/kernel/egress-secrets-proxy
 */

import { guardedFetch } from './guarded-fetch.ts'

export interface EgressSecretBinding {
  /** Exact lowercase hostname (e.g. `api.github.com`) or leading-dot suffix (e.g. `.openai.com`). */
  readonly host: string
  /** Outbound HTTP header name (e.g. `Authorization`, `x-api-key`). */
  readonly headerName: string
  /** Secret key name in the host vault. */
  readonly secretName: string
  /** Optional prefix prepended before the secret value (e.g. `Bearer `). */
  readonly prefix?: string
  /** Restrict allowed HTTP methods when set. */
  readonly methods?: readonly string[]
}

export interface EgressProxyRequest {
  readonly url: string
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  readonly timeoutMs?: number
}

export interface EgressProxyResponse {
  readonly status: number
  readonly ok: boolean
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export type SecretResolver = (name: string) => string | undefined

function matchesHost(hostname: string, pattern: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '')
  const p = pattern.toLowerCase().replace(/\.+$/, '')
  if (p === '') return false
  if (p.startsWith('.')) return h.endsWith(p) && h.length > p.length
  return h === p
}

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024

const FORBIDDEN_CALLER_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'upgrade',
  'te',
  'trailer',
])

function buildScrubPatterns(secrets: readonly string[]): string[] {
  const variants = new Set<string>()
  for (const secret of secrets) {
    if (secret.length < 6) continue
    variants.add(secret)
    const encoded = encodeURIComponent(secret)
    if (encoded.length >= 6) variants.add(encoded)
    const b64 = Buffer.from(secret, 'utf8').toString('base64')
    if (b64.length >= 6) variants.add(b64)
  }
  return [...variants].sort((a, b) => b.length - a.length)
}

function scrubText(text: string, patterns: readonly string[]): string {
  let out = text
  for (const pat of patterns) {
    if (out.includes(pat)) {
      out = out.replaceAll(pat, '[REDACTED_SECRET]')
    }
  }
  return out
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (res.body === null) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`EgressSecretsProxy blocked response exceeding ${maxBytes} bytes.`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Host-side proxy that resolves secret references strictly for allowlisted hosts,
 * refuses redirects to prevent credential leakage, and scrubs echoed secrets from responses.
 */
export class EgressSecretsProxy {
  private readonly bindings: EgressSecretBinding[]
  private readonly resolveSecret: SecretResolver
  private readonly fetcher: typeof guardedFetch

  constructor(
    resolveSecret: SecretResolver,
    bindings: readonly EgressSecretBinding[] = [],
    fetcher: typeof guardedFetch = guardedFetch,
  ) {
    this.resolveSecret = resolveSecret
    this.bindings = [...bindings]
    this.fetcher = fetcher
  }

  register(binding: EgressSecretBinding): void {
    this.bindings.push(binding)
  }

  listBindings(): readonly EgressSecretBinding[] {
    return [...this.bindings]
  }

  async send(request: EgressProxyRequest): Promise<EgressProxyResponse> {
    let parsed: URL
    try {
      parsed = new URL(request.url)
    } catch {
      throw new Error(`EgressSecretsProxy rejected invalid URL "${request.url}".`)
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(`EgressSecretsProxy requires HTTPS for credentialed egress (got "${parsed.protocol}").`)
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new Error('EgressSecretsProxy rejected URL with embedded credentials.')
    }

    const method = (request.method ?? 'GET').toUpperCase()
    const matched = this.bindings.filter(b =>
      matchesHost(parsed.hostname, b.host)
      && (b.methods === undefined || b.methods.map(m => m.toUpperCase()).includes(method)),
    )
    if (matched.length === 0) {
      throw new Error(`EgressSecretsProxy blocked request: host "${parsed.hostname}" has no allowlisted secret binding.`)
    }

    const boundHeaderNamesLower = new Set(matched.map(b => b.headerName.toLowerCase()))
    const headers: Record<string, string> = {}
    const seenCallerLower = new Set<string>()
    if (request.headers !== undefined) {
      for (const [rawKey, value] of Object.entries(request.headers)) {
        const lower = rawKey.trim().toLowerCase()
        if (lower === '' || FORBIDDEN_CALLER_HEADERS.has(lower) || boundHeaderNamesLower.has(lower)) continue
        if (/[\r\n]/.test(rawKey) || /[\r\n]/.test(value)) {
          throw new Error(`EgressSecretsProxy rejected invalid header "${rawKey}".`)
        }
        if (seenCallerLower.has(lower)) continue
        seenCallerLower.add(lower)
        headers[lower] = value
      }
    }

    const injectedValues: string[] = []
    for (const binding of matched) {
      const secret = this.resolveSecret(binding.secretName)?.trim()
      if (!secret) {
        throw new Error(`EgressSecretsProxy could not resolve secret "${binding.secretName}" for host "${parsed.hostname}".`)
      }
      headers[binding.headerName] = `${binding.prefix ?? ''}${secret}`
      injectedValues.push(secret)
    }

    const scrubPatterns = buildScrubPatterns(injectedValues)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Math.min(120_000, request.timeoutMs ?? 30_000)))
    try {
      const res = await this.fetcher(parsed, {
        method,
        headers,
        redirect: 'manual',
        ...(request.body !== undefined ? { body: request.body } : {}),
        signal: controller.signal,
      })
      if (res.redirected || (res.status >= 300 && res.status < 400)) {
        await res.body?.cancel().catch(() => {})
        throw new Error(`EgressSecretsProxy blocked redirect (${res.status}) to prevent credential leakage.`)
      }
      const rawBody = await readBoundedResponseText(res, MAX_RESPONSE_BYTES)
      const body = scrubText(rawBody, scrubPatterns)
      const resHeaders: Record<string, string> = {}
      res.headers.forEach((value, key) => {
        resHeaders[key] = scrubText(value, scrubPatterns)
      })
      return { status: res.status, ok: res.ok, headers: resHeaders, body }
    } finally {
      clearTimeout(timer)
    }
  }
}
