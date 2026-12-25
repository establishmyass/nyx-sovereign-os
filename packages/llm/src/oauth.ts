/**
 * Signing in to GitHub Copilot with a code, and keeping that sign-in and saved ones of other plans fresh.
 * @module @nyx-os/llm/oauth
 */

import { randomBytes } from 'node:crypto'
import type { CredentialsVault } from '@nyx-os/kernel'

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

interface PendingDeviceFlow {
  readonly deviceCode: string
  readonly expiresAt: number
  readonly intervalSec: number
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

function metaKeyFor(providerId: string): string {
  return `NYX_OAUTH_META_${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
}

export class OAuthSubscriptionBridge {
  private readonly pendingDevice = new Map<string, PendingDeviceFlow>()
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
}
