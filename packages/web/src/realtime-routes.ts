/** Authenticated signaling. A provider never receives the user's Nyx cookies or bot credentials. */
import { randomUUID } from 'node:crypto'
import type { CredentialsVault, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import type { NyxRouterService } from '@nyx-os/router'
import { REALTIME, acceptsSpeechKey, validVoiceId, type NyxVoiceService } from '@nyx-os/voice'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

/** New calls and periodic client-side checks bind to the last saved configuration. */
const revisions = new WeakMap<NyxKernel, string>()
function revision(kernel: NyxKernel): string {
  if (!revisions.has(kernel)) revisions.set(kernel, randomUUID())
  return revisions.get(kernel)!
}

export function realtimeStatus(kernel: NyxKernel): object {
  const config = kernel.get<NyxVoiceService>('voice')?.realtime()
  return config ? { realtime: { ...config, revision: revision(kernel) } } : {}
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

  revisions.delete(kernel)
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

function check(kernel: NyxKernel, body: JsonBody): NyxVoiceService {
  const voice = kernel.require<NyxVoiceService>('voice')
  const config = voice.realtime()
  if (!config || body.direct !== true || body.address !== config.address || body.model !== config.model ||
    body.voice !== config.voice || body.revision !== revision(kernel)) {
    throw new RequestError('Check your realtime voice settings and start a new call.', 409)
  }
  // A peer connection cannot reserve and verify model charges through the router.
  if (kernel.get<NyxRouterService>('router')?.hasHardLimit('realtime-voice')) {
    throw new RequestError('Direct calls are unavailable with a hard spending limit. Use a voice task.', 409)
  }
  return voice
}

export function registerRealtimeRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  let busy = false
  return [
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
          const voice = check(kernel, body)
          if (body.check === true) return {}
          if (typeof body.offer !== 'string' || !body.offer || body.offer.length > 65_536) throw new RequestError('Invalid call request.')
          if (busy) throw new RequestError('Another call is connecting.', 409)
          busy = true
          try {
            const answer = await voice.negotiate(body.offer, closed.signal)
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
