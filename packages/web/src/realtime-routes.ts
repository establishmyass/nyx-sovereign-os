/** Authenticated signaling. A provider never receives the user's Nyx cookies or bot credentials. */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { CredentialsVault, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import type { NyxRouterService } from '@nyx-os/router'
import { REALTIME, acceptsSpeechKey, validVoiceId, type NyxVoiceService } from '@nyx-os/voice'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

/** A settings change ends pending offers and wakes the authenticated clients watching this revision. */
interface Revision {
  readonly id: string
  readonly tag: string
  readonly revoke: AbortController
}
const revisions = new WeakMap<NyxKernel, Revision>()
const localKey = randomBytes(32)
function revoke(kernel: NyxKernel): void {
  const previous = revisions.get(kernel)
  revisions.delete(kernel)
  previous?.revoke.abort()
}

function revision(kernel: NyxKernel): Revision {
  // Vault changes can happen outside the voice screen, including a key rotation at the same URL.
  // Keep no plaintext copy. Only the independent random ID is sent to a device.
  const vault = kernel.require<CredentialsVault>('vault')
  const names = [...Object.values(REALTIME), REALTIME.key + '_URL']
  const tag = createHmac('sha256', localKey).update(JSON.stringify(vault.listSecretStatus(names)
    .map(({ key, source }) => [source, vault.resolve(key)]))).digest('hex')
  const old = revisions.get(kernel)
  if (old?.tag === tag) return old
  revoke(kernel)
  const next = { id: randomUUID(), tag, revoke: new AbortController() }
  revisions.set(kernel, next)
  return next
}

/** Briefly hold a check so a saved change reaches open calls without waiting for a polling interval. */
function waitForChange(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, 3000)
    if (signal.aborted) finish()
    else signal.addEventListener('abort', finish, { once: true })
  })
}

export function realtimeStatus(kernel: NyxKernel): object {
  const config = kernel.get<NyxVoiceService>('voice')?.realtime()
  return config ? { realtime: { ...config, revision: revision(kernel).id } } : {}
}

function save(kernel: NyxKernel, body: JsonBody): object {
  const vault = kernel.require<CredentialsVault>('vault')
  const voice = kernel.require<NyxVoiceService>('voice')
  const address = text(body.address)
  const model = text(body.model)
  const name = text(body.voice)
  const token = text(body.key)
  if (typeof body.address !== 'string' || (address && !voice.knowsRealtime(address))) {
    throw new RequestError('Enter an HTTPS or loopback HTTP realtime service address.')
  }
  if (address && (!validVoiceId(model) || !validVoiceId(name))) throw new RequestError('Enter a realtime model and voice ID.')
  if ((token && (!acceptsSpeechKey(address, token) || body.removeKey)) || (body.key !== undefined && typeof body.key !== 'string')) {
    throw new RequestError('Check the dedicated realtime service key.')
  }
  const binding = REALTIME.key + '_URL'
  if (vault.listSecretStatus([...Object.values(REALTIME), binding]).some(item => item.configured && item.source !== 'vault')) {
    throw new RequestError('Manage realtime voice on the server.')
  }

  revoke(kernel)
  // Disable the service until the complete update is in place. Never rebind an old credential.
  const previous = vault.resolve(REALTIME.address)
  vault.deleteSecret(REALTIME.address)
  if (!address || address !== previous || token || body.removeKey === true) {
    vault.deleteSecret(binding)
    vault.deleteSecret(REALTIME.key)
  }
  if (!address) {
    vault.deleteSecret(REALTIME.model)
    vault.deleteSecret(REALTIME.voice)
    return {}
  }
  if (token) {
    vault.setSecret(REALTIME.key, token)
    vault.setSecret(binding, address)
  }
  vault.setSecret(REALTIME.model, model)
  vault.setSecret(REALTIME.voice, name)
  vault.setSecret(REALTIME.address, address)
  return {}
}

function check(kernel: NyxKernel, body: JsonBody): { voice: NyxVoiceService, current: Revision } {
  const voice = kernel.require<NyxVoiceService>('voice')
  const config = voice.realtime()
  const current = revision(kernel)
  if (!config || body.direct !== true || body.address !== config.address || body.model !== config.model ||
    body.voice !== config.voice || body.revision !== current.id) {
    throw new RequestError('Check your realtime voice settings and start a new call.', 409)
  }
  // A peer connection cannot reserve and verify model charges through the router.
  if (kernel.get<NyxRouterService>('router')?.hasHardLimit('realtime-voice')) {
    throw new RequestError('Direct calls are unavailable with a hard spending limit. Use a voice task.', 409)
  }
  return { voice, current }
}

export function registerRealtimeRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  let busy = false
  let watches = 0
  return [
    () => revoke(kernel),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/nyx/realtime', auth: 'required',
      handler: async (req, res) => { await sendJson(res, async () => save(kernel, await readJson(req, 8192))) },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/voice/realtime', auth: 'required',
      handler: async (req, res) => {
        const closed = new AbortController()
        res.once('close', () => closed.abort())
        await sendJson(res, async () => {
          const body = await readJson(req, 98_304)
          const { voice, current } = check(kernel, body)
          const signal = AbortSignal.any([closed.signal, current.revoke.signal])
          if (body.check === true) {
            if (body.watch === true) {
              if (watches >= 16) throw new RequestError('Too many direct calls.', 429)
              watches++
              try { await waitForChange(signal) } finally { watches-- }
              check(kernel, body)
            }
            return { revision: current.id }
          }
          if (typeof body.offer !== 'string' || !body.offer || body.offer.length > 65_536) throw new RequestError('Invalid call request.')
          if (busy) throw new RequestError('Another call is connecting.', 409)
          busy = true
          try {
            const answer = await voice.negotiate(body.offer, signal)
            check(kernel, body)
            return { answer }
          } catch {
            throw new RequestError('Could not connect to the realtime service. Check its address, key, model and voice.', 422)
          } finally { busy = false }
        })
      },
    }),
  ]
}
