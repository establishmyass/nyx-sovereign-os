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

    const method = (request.method ?? 'GET').toUpperCase()
    const matched = this.bindings.filter(b =>
      matchesHost(parsed.hostname, b.host)
      && (b.methods === undefined || b.methods.map(m => m.toUpperCase()).includes(method)),
    )
    if (matched.length === 0) {
      throw new Error(`EgressSecretsProxy blocked request: host "${parsed.hostname}" has no allowlisted secret binding.`)
    }

    const headers: Record<string, string> = { ...(request.headers ?? {}) }
    const injectedValues: string[] = []
    for (const binding of matched) {
      const secret = this.resolveSecret(binding.secretName)?.trim()
      if (!secret) {
        throw new Error(`EgressSecretsProxy could not resolve secret "${binding.secretName}" for host "${parsed.hostname}".`)
      }
      headers[binding.headerName] = `${binding.prefix ?? ''}${secret}`
      injectedValues.push(secret)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Math.min(120_000, request.timeoutMs ?? 30_000)))
    try {
      const res = await this.fetcher(parsed, {
        method,
        headers,
        ...(request.body !== undefined ? { body: request.body } : {}),
        signal: controller.signal,
      })
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`EgressSecretsProxy blocked redirect (${res.status}) to prevent credential leakage.`)
      }
      let body = await res.text()
      for (const secret of injectedValues) {
        if (secret.length >= 6 && body.includes(secret)) {
          body = body.replaceAll(secret, '[REDACTED_SECRET]')
        }
      }
      const resHeaders: Record<string, string> = {}
      res.headers.forEach((value, key) => {
        let safeVal = value
        for (const secret of injectedValues) {
          if (secret.length >= 6 && safeVal.includes(secret)) {
            safeVal = safeVal.replaceAll(secret, '[REDACTED_SECRET]')
          }
        }
        resHeaders[key] = safeVal
      })
      return { status: res.status, ok: res.ok, headers: resHeaders, body }
    } finally {
      clearTimeout(timer)
    }
  }
}
