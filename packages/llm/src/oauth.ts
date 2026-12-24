/**
 * Built-in zero-dependency OAuth 2.0 S256 PKCE, GitHub Copilot Device Code flow,
 * and automatic `refresh_token` rotation bridge backed by `CredentialsVault`.
 * @module @nyx-os/llm/oauth
 */

import { createHash, randomBytes } from 'node:crypto'
import type { CredentialsVault } from '@nyx-os/kernel'

export interface PkcePair {
  readonly codeVerifier: string
  readonly codeChallenge: string
}

export interface OAuthProviderStatus {
  readonly providerId: string
  readonly connected: boolean
  readonly method: 'device-code' | 'oauth-pkce' | 'refresh-token' | 'api-key' | 'none'
  readonly expiresAt: number | null
  readonly autoRefresh: boolean
}

export interface CopilotDeviceStartResult {
  readonly flowId: string
  readonly userCode: string
  readonly verificationUri: string
  readonly expiresAt: number
  readonly intervalSec: number
}

export interface CopilotDevicePollResult {
  readonly status: 'authorized' | 'pending' | 'expired' | 'error'
  readonly expiresAt?: number
  readonly error?: string
}

export interface PkceStartInput {
  readonly providerId: string
  readonly clientId: string
  readonly redirectUri: string
  readonly authorizeUrl?: string
  readonly tokenUrl?: string
  readonly clientSecret?: string
  readonly scopes?: string
}

export interface PkceStartResult {
  readonly state: string
  readonly providerId: string
  readonly authorizeUrl: string
  readonly redirectUri: string
}

interface PendingDeviceFlow {
  readonly deviceCode: string
  readonly expiresAt: number
  readonly intervalSec: number
}

interface PendingPkceFlow {
  readonly providerId: string
  readonly codeVerifier: string
  readonly tokenUrl: string
  readonly clientId: string
  readonly clientSecret?: string
  readonly redirectUri: string
  readonly expiresAt: number
}

interface StoredOAuthMeta {
  readonly providerId: string
  readonly accessKey: string
  readonly refreshToken?: string
  readonly tokenUrl?: string
  readonly clientId?: string
  readonly clientSecret?: string
  readonly expiresAt: number
  readonly method: 'device-code' | 'oauth-pkce' | 'refresh-token'
}

const COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98'

const DEFAULT_OAUTH_ENDPOINTS: Readonly<Record<string, { authorizeUrl: string; tokenUrl: string; scopes: string; accessKey: string }>> = {
  google: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: 'https://www.googleapis.com/auth/generative-language.retriever openid email',
    accessKey: 'GOOGLE_OAUTH_ACCESS_TOKEN',
  },
  openai: {
    authorizeUrl: 'https://auth.openai.com/oauth/authorize',
    tokenUrl: 'https://auth.openai.com/oauth/token',
    scopes: 'openid profile email offline_access',
    accessKey: 'OPENAI_OAUTH_TOKEN',
  },
  anthropic: {
    authorizeUrl: 'https://console.anthropic.com/oauth/authorize',
    tokenUrl: 'https://console.anthropic.com/v1/oauth/token',
    scopes: 'user:inference user:profile',
    accessKey: 'ANTHROPIC_OAUTH_TOKEN',
  },
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function metaKeyFor(providerId: string): string {
  return `NYX_OAUTH_META_${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
}

function accessKeyFor(providerId: string): string {
  const norm = providerId.toLowerCase()
  if (norm === 'github-copilot' || norm === 'copilot') return 'GITHUB_COPILOT_OAUTH_TOKEN'
  const preset = DEFAULT_OAUTH_ENDPOINTS[norm]
  if (preset !== undefined) return preset.accessKey
  return `${norm.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_OAUTH_TOKEN`
}

function apiKeyFor(providerId: string): string {
  const norm = providerId.toLowerCase()
  if (norm === 'github-copilot') return 'GITHUB_COPILOT_TOKEN'
  if (norm === 'google') return 'GEMINI_API_KEY'
  if (norm === 'openai') return 'OPENAI_API_KEY'
  if (norm === 'anthropic') return 'ANTHROPIC_API_KEY'
  return `${norm.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

/** Generate an RFC 7636 S256 PKCE verifier/challenge pair. */
export function generatePkcePair(): PkcePair {
  const codeVerifier = toBase64Url(randomBytes(32))
  const codeChallenge = toBase64Url(createHash('sha256').update(codeVerifier).digest())
  return { codeVerifier, codeChallenge }
}

/** Native OAuth 2.0 subscription login & refresh-token rotation bridge. */
export class OAuthSubscriptionBridge {
  private readonly pendingDevice = new Map<string, PendingDeviceFlow>()
  private readonly pendingPkce = new Map<string, PendingPkceFlow>()
  private readonly runtimeSecrets = new Map<string, string>()
  private copilotSessionCache: { token: string; expiresAt: number } | undefined

  private getSecret(key: string, vault?: CredentialsVault): string | undefined {
    const v = vault?.resolve(key)
    if (v !== undefined && v.length > 0) return v
    const envVal = process.env[key]
    if (envVal !== undefined && envVal.length > 0) return envVal
    return this.runtimeSecrets.get(key)
  }

  private setSecret(key: string, value: string, vault?: CredentialsVault): void {
    this.runtimeSecrets.set(key, value)
    if (vault !== undefined) {
      vault.setSecret(key, value)
    }
  }

  private readMeta(providerId: string, vault?: CredentialsVault): StoredOAuthMeta | undefined {
    const raw = this.getSecret(metaKeyFor(providerId), vault)
    if (raw === undefined) return undefined
    try {
      return JSON.parse(raw) as StoredOAuthMeta
    } catch {
      return undefined
    }
  }

  private writeMeta(meta: StoredOAuthMeta, vault?: CredentialsVault): void {
    this.setSecret(metaKeyFor(meta.providerId), JSON.stringify(meta), vault)
  }

  /** Begin a GitHub Copilot OAuth Device Code authorization flow. */
  async startCopilotDeviceFlow(fetchFn: typeof fetch = fetch): Promise<CopilotDeviceStartResult> {
    const res = await fetchFn('https://github.com/login/device/code', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: COPILOT_CLIENT_ID,
        scope: 'read:user',
      }).toString(),
    })
    if (!res.ok) {
      const txt = await res.text().catch(() => '')
      throw new Error(`GitHub device flow failed (HTTP ${res.status}): ${txt.slice(0, 200)}`)
    }
    const json = await res.json() as {
      device_code?: string
      user_code?: string
      verification_uri?: string
      expires_in?: number
      interval?: number
    }
    if (!json.device_code || !json.user_code || !json.verification_uri) {
      throw new Error('GitHub device flow returned incomplete response.')
    }
    const flowId = randomBytes(12).toString('hex')
    const expiresAt = Date.now() + Math.max(60, json.expires_in ?? 900) * 1000
    const intervalSec = Math.max(2, json.interval ?? 5)
    this.pendingDevice.set(flowId, { deviceCode: json.device_code, expiresAt, intervalSec })
    return {
      flowId,
      userCode: json.user_code,
      verificationUri: json.verification_uri,
      expiresAt,
      intervalSec,
    }
  }

  /** Poll a pending GitHub Copilot device flow and exchange for a short-lived Copilot session token when authorized. */
  async pollCopilotDeviceFlow(
    flowId: string,
    vault?: CredentialsVault,
    fetchFn: typeof fetch = fetch,
  ): Promise<CopilotDevicePollResult> {
    const pending = this.pendingDevice.get(flowId)
    if (pending === undefined) return { status: 'expired', error: 'Device flow not found.' }
    if (Date.now() >= pending.expiresAt) {
      this.pendingDevice.delete(flowId)
      return { status: 'expired', error: 'Device code expired.' }
    }
    const res = await fetchFn('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: COPILOT_CLIENT_ID,
        device_code: pending.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }).toString(),
    })
    const json = await res.json().catch(() => ({})) as { access_token?: string; error?: string; error_description?: string }
    if (json.access_token) {
      this.pendingDevice.delete(flowId)
      this.setSecret('GITHUB_COPILOT_OAUTH_TOKEN', json.access_token, vault)
      const expiresAt = await this.exchangeCopilotToken(json.access_token, vault, fetchFn).catch(() => Date.now() + 1_800_000)
      this.writeMeta({
        providerId: 'github-copilot',
        accessKey: 'GITHUB_COPILOT_OAUTH_TOKEN',
        expiresAt,
        method: 'device-code',
      }, vault)
      return { status: 'authorized', expiresAt }
    }
    if (json.error === 'authorization_pending' || json.error === 'slow_down') {
      return { status: 'pending' }
    }
    if (json.error === 'expired_token') {
      this.pendingDevice.delete(flowId)
      return { status: 'expired', error: json.error_description ?? 'expired_token' }
    }
    return { status: 'error', error: json.error_description ?? json.error ?? `HTTP ${res.status}` }
  }

  private async exchangeCopilotToken(
    githubOauthToken: string,
    vault?: CredentialsVault,
    fetchFn: typeof fetch = fetch,
  ): Promise<number> {
    const res = await fetchFn('https://api.github.com/copilot_internal/v2/token', {
      headers: {
        authorization: `token ${githubOauthToken}`,
        accept: 'application/json',
        'user-agent': 'NyxOS/4.1',
      },
    })
    if (!res.ok) {
      throw new Error(`Copilot token exchange failed (HTTP ${res.status}).`)
    }
    const json = await res.json() as { token?: string; expires_at?: number }
    if (!json.token) throw new Error('Copilot token exchange omitted token.')
    const expiresAt = typeof json.expires_at === 'number'
      ? (json.expires_at > 1e12 ? json.expires_at : json.expires_at * 1000)
      : Date.now() + 1_800_000
    this.copilotSessionCache = { token: json.token, expiresAt }
    this.setSecret('GITHUB_COPILOT_TOKEN', json.token, vault)
    return expiresAt
  }

  /** Begin an OAuth 2.0 S256 PKCE login flow for Google, OpenAI, Anthropic, or custom OAuth providers. */
  startPkceFlow(input: PkceStartInput): PkceStartResult {
    const providerId = input.providerId.trim().toLowerCase()
    const preset = DEFAULT_OAUTH_ENDPOINTS[providerId]
    const authorizeUrl = input.authorizeUrl?.trim() || preset?.authorizeUrl
    const tokenUrl = input.tokenUrl?.trim() || preset?.tokenUrl
    if (!authorizeUrl || !tokenUrl) {
      throw new Error(`OAuth endpoints required for provider "${providerId}".`)
    }
    const clientId = input.clientId.trim()
    if (!clientId) throw new Error('OAuth clientId is required.')
    const scopes = input.scopes?.trim() || preset?.scopes || 'openid email'
    const pkce = generatePkcePair()
    const state = toBase64Url(randomBytes(16))
    const url = new URL(authorizeUrl)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', clientId)
    url.searchParams.set('redirect_uri', input.redirectUri)
    url.searchParams.set('scope', scopes)
    url.searchParams.set('state', state)
    url.searchParams.set('code_challenge', pkce.codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
    if (providerId === 'google') {
      url.searchParams.set('access_type', 'offline')
      url.searchParams.set('prompt', 'consent')
    }
    this.pendingPkce.set(state, {
      providerId,
      codeVerifier: pkce.codeVerifier,
      tokenUrl,
      clientId,
      ...(input.clientSecret ? { clientSecret: input.clientSecret } : {}),
      redirectUri: input.redirectUri,
      expiresAt: Date.now() + 900_000,
    })
    return {
      state,
      providerId,
      authorizeUrl: url.toString(),
      redirectUri: input.redirectUri,
    }
  }

  /** Complete an OAuth 2.0 PKCE flow by exchanging the authorization code and saving tokens to Vault. */
  async completePkceFlow(
    input: { readonly state: string; readonly code: string },
    vault?: CredentialsVault,
    fetchFn: typeof fetch = fetch,
  ): Promise<{ providerId: string; expiresAt: number; autoRefresh: boolean }> {
    const pending = this.pendingPkce.get(input.state)
    if (pending === undefined || Date.now() >= pending.expiresAt) {
      this.pendingPkce.delete(input.state)
      throw new Error('OAuth PKCE state is invalid or expired.')
    }
    this.pendingPkce.delete(input.state)
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code.trim(),
      redirect_uri: pending.redirectUri,
      client_id: pending.clientId,
      code_verifier: pending.codeVerifier,
    })
    if (pending.clientSecret) params.set('client_secret', pending.clientSecret)
    const res = await fetchFn(pending.tokenUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '')
      throw new Error(`OAuth token exchange failed (HTTP ${res.status}): ${errTxt.slice(0, 200)}`)
    }
    const json = await res.json() as { access_token?: string; refresh_token?: string; expires_in?: number }
    if (!json.access_token) throw new Error('OAuth token response omitted access_token.')
    const accessKey = accessKeyFor(pending.providerId)
    const expiresAt = Date.now() + Math.max(60, json.expires_in ?? 3600) * 1000
    this.setSecret(accessKey, json.access_token, vault)
    this.writeMeta({
      providerId: pending.providerId,
      accessKey,
      ...(json.refresh_token ? { refreshToken: json.refresh_token } : {}),
      tokenUrl: pending.tokenUrl,
      clientId: pending.clientId,
      ...(pending.clientSecret ? { clientSecret: pending.clientSecret } : {}),
      expiresAt,
      method: 'oauth-pkce',
    }, vault)
    return { providerId: pending.providerId, expiresAt, autoRefresh: Boolean(json.refresh_token) }
  }

  /** Save a refresh_token directly and immediately exchange it for a fresh access_token. */
  async saveRefreshCredentials(
    input: {
      readonly providerId: string
      readonly refreshToken: string
      readonly clientId: string
      readonly tokenUrl?: string
      readonly clientSecret?: string
    },
    vault?: CredentialsVault,
    fetchFn: typeof fetch = fetch,
  ): Promise<{ providerId: string; expiresAt: number }> {
    const providerId = input.providerId.trim().toLowerCase()
    const tokenUrl = input.tokenUrl?.trim() || DEFAULT_OAUTH_ENDPOINTS[providerId]?.tokenUrl
    if (!tokenUrl) throw new Error(`tokenUrl is required for provider "${providerId}".`)
    const meta: StoredOAuthMeta = {
      providerId,
      accessKey: accessKeyFor(providerId),
      refreshToken: input.refreshToken.trim(),
      tokenUrl,
      clientId: input.clientId.trim(),
      ...(input.clientSecret ? { clientSecret: input.clientSecret.trim() } : {}),
      expiresAt: 0,
      method: 'refresh-token',
    }
    this.writeMeta(meta, vault)
    const refreshed = await this.rotateRefreshToken(meta, vault, fetchFn)
    return { providerId, expiresAt: refreshed.expiresAt }
  }

  private async rotateRefreshToken(
    meta: StoredOAuthMeta,
    vault?: CredentialsVault,
    fetchFn: typeof fetch = fetch,
  ): Promise<StoredOAuthMeta> {
    if (!meta.refreshToken || !meta.tokenUrl || !meta.clientId) return meta
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: meta.refreshToken,
      client_id: meta.clientId,
    })
    if (meta.clientSecret) params.set('client_secret', meta.clientSecret)
    const res = await fetchFn(meta.tokenUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })
    if (!res.ok) {
      throw new Error(`OAuth refresh failed for ${meta.providerId} (HTTP ${res.status}).`)
    }
    const json = await res.json() as { access_token?: string; refresh_token?: string; expires_in?: number }
    if (!json.access_token) throw new Error('OAuth refresh response omitted access_token.')
    const updated: StoredOAuthMeta = {
      ...meta,
      ...(json.refresh_token ? { refreshToken: json.refresh_token } : {}),
      expiresAt: Date.now() + Math.max(60, json.expires_in ?? 3600) * 1000,
    }
    this.setSecret(meta.accessKey, json.access_token, vault)
    this.writeMeta(updated, vault)
    return updated
  }

  /** Proactively refresh expiring OAuth or GitHub Copilot session tokens before streaming. */
  async ensureFreshToken(providerId: string, vault?: CredentialsVault, fetchFn: typeof fetch = fetch): Promise<boolean> {
    const norm = providerId.trim().toLowerCase()
    if (norm === 'github-copilot' || norm === 'copilot') {
      const ghOauth = this.getSecret('GITHUB_COPILOT_OAUTH_TOKEN', vault)
      if (!ghOauth) return false
      if (this.copilotSessionCache && this.copilotSessionCache.expiresAt - Date.now() > 60_000) {
        return true
      }
      await this.exchangeCopilotToken(ghOauth, vault, fetchFn)
      return true
    }
    const meta = this.readMeta(norm, vault)
    if (meta === undefined || !meta.refreshToken) return false
    if (meta.expiresAt - Date.now() > 60_000) return true
    await this.rotateRefreshToken(meta, vault, fetchFn)
    return true
  }

  /** List safe (zero-secret) OAuth & subscription auth status for primary providers. */
  listStatuses(vault?: CredentialsVault): OAuthProviderStatus[] {
    return ['github-copilot', 'openai', 'anthropic', 'google'].map((providerId) => {
      const meta = this.readMeta(providerId, vault)
      const oauthTok = this.getSecret(accessKeyFor(providerId), vault)
      const apiKey = this.getSecret(apiKeyFor(providerId), vault)
      if (meta !== undefined && oauthTok !== undefined) {
        return {
          providerId,
          connected: true,
          method: meta.method,
          expiresAt: meta.expiresAt || null,
          autoRefresh: meta.method === 'device-code' || Boolean(meta.refreshToken),
        }
      }
      if (oauthTok !== undefined) {
        return {
          providerId,
          connected: true,
          method: providerId === 'github-copilot' ? 'device-code' : 'oauth-pkce',
          expiresAt: null,
          autoRefresh: providerId === 'github-copilot',
        }
      }
      if (apiKey !== undefined) {
        return { providerId, connected: true, method: 'api-key', expiresAt: null, autoRefresh: false }
      }
      return { providerId, connected: false, method: 'none', expiresAt: null, autoRefresh: false }
    })
  }
}
