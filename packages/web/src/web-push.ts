/**
 * Zero-dependency RFC 8292 VAPID ES256 & RFC 8291 `aes128gcm` Web Push service.
 * Stores VAPID keys encrypted inside CredentialsVault (`VAPID_PRIVATE_JWK`, `VAPID_PUBLIC_KEY`)
 * and subscriptions in-memory (persisted as JSON in vault key `WEB_PUSH_SUBSCRIPTIONS` when vault is present).
 * @module @nyx-os/web/web-push
 */

import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type JsonWebKey,
} from 'node:crypto'
import { guardedFetch, isHostersOwn, isLocalHost, type CredentialsVault, type Disposer } from '@nyx-os/kernel'

/** Names are checked again where the connection is made, including names from saved subscriptions. */
export function isPushEndpoint(address: string): boolean {
  const url = URL.parse(address)
  return url !== null && url.protocol === 'https:' && !url.username && !url.password && !url.hash &&
    !isHostersOwn(url.hostname) && !isLocalHost(url.hostname)
}

export interface PushSubscriptionRecord {
  readonly endpoint: string
  readonly keys: {
    readonly p256dh: string
    readonly auth: string
  }
  /** The signed-in device that gets the alerts. */
  readonly deviceId?: string
  readonly createdAt: number
}

export interface VapidKeyPair {
  readonly publicKeyBase64Url: string
  readonly privateJwk: JsonWebKey
}

function hmacSha256(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64url')
}

function fromBase64Url(str: string): Buffer {
  return Buffer.from(str, 'base64url')
}

/** Generate or retrieve a persistent P-256 VAPID key pair from CredentialsVault. */
export function getOrCreateVapidKeys(vault: CredentialsVault | undefined): VapidKeyPair {
  const existingPub = vault?.resolve('VAPID_PUBLIC_KEY')
  const existingPriv = vault?.resolve('VAPID_PRIVATE_JWK')
  if (existingPub && existingPriv) {
    try {
      const privateJwk = JSON.parse(existingPriv) as JsonWebKey
      return { publicKeyBase64Url: existingPub, privateJwk }
    } catch {
      // Regenerate corrupted JWK cleanly.
    }
  }
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const privateJwk = privateKey.export({ format: 'jwk' }) as JsonWebKey
  const pubJwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  const uncompressed = Buffer.concat([
    Buffer.from([0x04]),
    fromBase64Url(pubJwk.x),
    fromBase64Url(pubJwk.y),
  ])
  const publicKeyBase64Url = toBase64Url(uncompressed)
  if (vault !== undefined) {
    vault.setSecret('VAPID_PUBLIC_KEY', publicKeyBase64Url)
    vault.setSecret('VAPID_PRIVATE_JWK', JSON.stringify(privateJwk))
  }
  return { publicKeyBase64Url, privateJwk }
}

/** Create an RFC 8292 `Authorization: vapid t=..., k=...` ES256 header. */
export function createVapidAuthHeader(
  endpoint: string,
  keys: VapidKeyPair,
  subject: string = 'mailto:owner@nyx-os.local',
): string {
  const aud = new URL(endpoint).origin
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600
  const headerB64 = toBase64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const payloadB64 = toBase64Url(Buffer.from(JSON.stringify({ aud, exp, sub: subject })))
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`)
  const privateKey = createPrivateKey({ key: keys.privateJwk, format: 'jwk' })
  const sig = sign('sha256', signingInput, { key: privateKey, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${headerB64}.${payloadB64}.${toBase64Url(sig)}, k=${keys.publicKeyBase64Url}`
}

/** Encrypt a UTF-8 push payload per RFC 8291 (`aes128gcm` content encoding). */
export function encryptWebPushPayload(
  payload: string | Buffer,
  uaPublicBase64Url: string,
  authSecretBase64Url: string,
  options?: { readonly salt?: Buffer },
): Buffer {
  const uaPublic = fromBase64Url(uaPublicBase64Url)
  const authSecret = fromBase64Url(authSecretBase64Url)
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid Web Push p256dh public key (expected 65-byte uncompressed P-256 point).')
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid Web Push auth secret (expected 16 bytes).')
  }

  const salt = options?.salt ?? randomBytes(16)
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const ecdhSecret = ecdh.computeSecret(uaPublic)

  // RFC 8291 Section 3.4 key derivation
  const prkKey = hmacSha256(authSecret, ecdhSecret)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic])
  const ikm = hmacSha256(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]))

  // RFC 8188 Section 2.2/2.3 CEK and Nonce
  const prk = hmacSha256(salt, ikm)
  const cekInfo = Buffer.from('Content-Encoding: aes128gcm\0')
  const cek = hmacSha256(prk, Buffer.concat([cekInfo, Buffer.from([1])])).subarray(0, 16)
  const nonceInfo = Buffer.from('Content-Encoding: nonce\0')
  const nonce = hmacSha256(prk, Buffer.concat([nonceInfo, Buffer.from([1])])).subarray(0, 12)

  const plaintext = Buffer.concat([
    Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8'),
    Buffer.from([0x02]),
  ])
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])

  const rs = Buffer.alloc(4)
  rs.writeUInt32BE(4096, 0)
  const idlen = Buffer.from([asPublic.length])
  return Buffer.concat([salt, rs, idlen, asPublic, ciphertext])
}

export interface PushMessage {
  readonly title: string
  readonly body: string
  readonly url?: string
  /** A new alert with the same tag replaces the old one. */
  readonly tag?: string
  readonly ttlSec?: number
  readonly urgent?: boolean
}

/** One alert on its way to the Android app, or the news that an alert is over. */
export interface AppAlert {
  /** Goes up all the time, also across restarts, so that a phone can say what it has already. */
  readonly id: number
  readonly event: 'alert' | 'gone'
  readonly data: object
}

const LONGEST_WAIT_MS = 4 * 3_600_000
const MOST_WAITING = 50

export class WebPushHub {
  private readonly subscriptions = new Map<string, PushSubscriptionRecord>()
  /** The Android app keeps a line of its own to this server, so its alerts pass nobody else. */
  private readonly appLines = new Set<(alert: AppAlert) => void>()
  /** Alerts of the last hours, for a phone that lost its line for a while. */
  private waiting: (AppAlert & { readonly tag: string, readonly endsAt: number })[] = []
  private lastId = 0
  private keys: VapidKeyPair | undefined
  private loaded = false
  private current: (id: string | undefined) => boolean = () => true

  bindDevices(current: (id: string | undefined) => boolean): void {
    this.current = current
  }

  private ensureLoaded(vault: CredentialsVault | undefined): VapidKeyPair {
    if (this.keys === undefined) {
      this.keys = getOrCreateVapidKeys(vault)
    }
    if (!this.loaded && vault !== undefined) {
      this.loaded = true
      const raw = vault.resolve('WEB_PUSH_SUBSCRIPTIONS')
      if (raw) {
        try {
          const list = JSON.parse(raw) as PushSubscriptionRecord[]
          if (Array.isArray(list)) {
            for (const item of list) {
              if (item && typeof item.endpoint === 'string' && isPushEndpoint(item.endpoint) && item.keys?.p256dh && item.keys?.auth) {
                this.subscriptions.set(item.endpoint, item)
              }
            }
          }
        } catch {
          // Ignore malformed persisted subscriptions.
        }
      }
    }
    return this.keys
  }

  private persist(vault: CredentialsVault | undefined): void {
    if (vault === undefined) return
    vault.setSecret('WEB_PUSH_SUBSCRIPTIONS', JSON.stringify(Array.from(this.subscriptions.values())))
  }

  status(vault: CredentialsVault | undefined): { publicKey: string; subscriberCount: number } {
    const keys = this.ensureLoaded(vault)
    return { publicKey: keys.publicKeyBase64Url, subscriberCount: this.subscriptions.size }
  }

  subscribe(input: { endpoint: string; keys: { p256dh: string; auth: string }; deviceId?: string }, vault: CredentialsVault | undefined): PushSubscriptionRecord {
    if (!isPushEndpoint(input.endpoint)) throw new Error('This device sent no address for alerts.')
    this.ensureLoaded(vault)
    const existing = this.subscriptions.get(input.endpoint)
    if (!this.current(input.deviceId) || (existing && existing.deviceId !== input.deviceId && this.current(existing.deviceId))) {
      throw new Error('Enable alerts from the signed-in device.')
    }
    const rec: PushSubscriptionRecord = {
      endpoint: input.endpoint,
      keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
      ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
      createdAt: Date.now(),
    }
    this.subscriptions.set(rec.endpoint, rec)
    this.persist(vault)
    return rec
  }

  hasSubscription(endpoint: string, vault: CredentialsVault | undefined, id?: string): boolean {
    this.ensureLoaded(vault)
    const record = this.subscriptions.get(endpoint)
    return record !== undefined && record.deviceId === id && this.current(id)
  }

  unsubscribe(endpoint: string, vault: CredentialsVault | undefined, id?: string): boolean {
    if (!this.hasSubscription(endpoint, vault, id)) return false
    const removed = this.subscriptions.delete(endpoint)
    if (removed) this.persist(vault)
    return removed
  }

  /** Forget the devices that are no longer signed in, so that a lost phone gets no more alerts. */
  prune(vault: CredentialsVault | undefined): void {
    if (!this.loaded && !vault?.resolve('WEB_PUSH_SUBSCRIPTIONS') && this.subscriptions.size === 0) return
    this.ensureLoaded(vault)
    const gone = [...this.subscriptions.values()].filter(sub => !this.current(sub.deviceId))
    for (const sub of gone) this.subscriptions.delete(sub.endpoint)
    if (gone.length > 0) this.persist(vault)
  }

  /**
   * Give a phone every alert from now on, and first the ones that it missed.
   * @param after the last alert that it has, or `undefined` for a phone that begins now
   */
  openAppLine(after: number | undefined, send: (alert: AppAlert) => void): Disposer {
    if (after !== undefined) {
      const now = Date.now()
      for (const alert of this.waiting) if (alert.id > after && alert.endsAt > now) send(alert)
    }
    this.appLines.add(send)
    return () => { this.appLines.delete(send) }
  }

  /** The number that a phone starts from, so that it can later ask for what came after it. */
  get lastAlertId(): number {
    return this.lastId
  }

  private tellApps(event: AppAlert['event'], tag: string, data: object, ttlMs: number): void {
    const now = Date.now()
    this.lastId = Math.max(this.lastId + 1, now)
    const alert = { id: this.lastId, event, data, tag, endsAt: now + Math.min(ttlMs, LONGEST_WAIT_MS) }
    // A newer alert with the same tag replaces the old one.
    this.waiting = [...this.waiting.filter(item => item.tag !== tag && item.endsAt > now), alert].slice(-MOST_WAITING)
    for (const send of this.appLines) send(alert)
  }

  /** The question or draft behind an alert is decided, so it can leave the screen of the phone. */
  withdraw(tag: string): void {
    this.tellApps('gone', tag, { tag }, LONGEST_WAIT_MS)
  }

  async broadcast(
    message: PushMessage,
    vault: CredentialsVault | undefined,
    fetchFn?: typeof fetch,
  ): Promise<{ sent: number; failed: number; pruned: number }> {
    const keys = this.ensureLoaded(vault)
    const payload = {
      title: message.title,
      body: message.body,
      url: message.url ?? '/',
      tag: message.tag ?? 'nyx-os',
    }
    this.tellApps('alert', payload.tag, payload, (message.ttlSec ?? 14_400) * 1000)
    if (this.subscriptions.size === 0) return { sent: this.appLines.size, failed: 0, pruned: 0 }
    const jsonPayload = JSON.stringify(payload)
    let sent = this.appLines.size
    let failed = 0
    let pruned = 0
    const toRemove: PushSubscriptionRecord[] = []
    // Recheck after each await. A revocation or a fresh subscription can arrive mid-broadcast.
    const snapshot = [...this.subscriptions.values()]
    for (const sub of snapshot) {
      if (this.subscriptions.get(sub.endpoint) !== sub) continue
      if (!this.current(sub.deviceId)) {
        toRemove.push(sub)
        continue
      }
      try {
        if (!isPushEndpoint(sub.endpoint)) throw new Error('Invalid address for alerts.')
        const encrypted = encryptWebPushPayload(jsonPayload, sub.keys.p256dh, sub.keys.auth)
        const authHeader = createVapidAuthHeader(sub.endpoint, keys)
        const init = {
          method: 'POST',
          headers: {
            authorization: authHeader,
            'content-encoding': 'aes128gcm',
            'content-type': 'application/octet-stream',
            // How long the push service keeps an alert for a phone that is offline.
            ttl: String(message.ttlSec ?? 14_400),
            urgency: message.urgent === true ? 'high' : 'normal',
          },
          body: new Uint8Array(encrypted),
          redirect: 'manual' as const,
          signal: AbortSignal.timeout(8_000),
        }
        const res = await (fetchFn ? fetchFn(sub.endpoint, init) : guardedFetch(new URL(sub.endpoint), init))
        await res.body?.cancel()
        if (res.status === 404 || res.status === 410) {
          toRemove.push(sub)
        } else if (res.ok) {
          sent += 1
        } else {
          failed += 1
        }
      } catch {
        failed += 1
      }
    }
    if (toRemove.length > 0) {
      for (const sub of toRemove) {
        if (this.subscriptions.get(sub.endpoint) === sub && this.subscriptions.delete(sub.endpoint)) pruned += 1
      }
      if (pruned > 0) this.persist(vault)
    }
    return { sent, failed, pruned }
  }
}
