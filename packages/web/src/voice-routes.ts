/** Speech settings, private transcription and progressive audio playback. */
import { once } from 'node:events'
import type { ServerResponse } from 'node:http'
import { writeJson, type CredentialsVault, type Disposer, type NyxHttpServer, type NyxKernel } from '@nyx-os/kernel'
import { acceptsSpeechKey, OWN_SERVER, SPEECH_KEY, SPEECH_MODEL, SPEECH_VOICE, type NyxVoiceService } from '@nyx-os/voice'
import { realtimeStatus, registerRealtimeRoutes } from './realtime-routes.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

const MAX_RECORDING_BYTES = 8_388_608
const ADDRESS_HINT = 'Use HTTPS, or a private network address for local HTTP or Wyoming. Put credentials in the key field.'
const KEY_HINT = 'A dedicated key needs an HTTPS service or a loopback address.'

export function voiceStatus(kernel: NyxKernel): object {
  const vault = kernel.require<CredentialsVault>('vault')
  const voice = kernel.get<NyxVoiceService>('voice')
  // Never include credentials from a legacy URL in the app response or the device cache.
  const show = (name: string): string => {
    const url = vault.resolve(name)?.trim() ?? ''
    return voice?.knows(url) === true ? url : ''
  }
  return {
    ...realtimeStatus(kernel),
    canListen: voice?.canHear() ?? false,
    canSpeak: voice?.canSpeak() ?? false,
    listenUrl: show(OWN_SERVER.hear),
    speakUrl: show(OWN_SERVER.speak),
    listenModel: vault.resolve(SPEECH_MODEL.hear),
    speakModel: vault.resolve(SPEECH_MODEL.speak),
    speakVoice: vault.resolve(SPEECH_VOICE),
    ...(voice?.hasKey('hear') ? { hasListenKey: true } : {}),
    ...(voice?.hasKey('speak') ? { hasSpeakKey: true } : {}),
  }
}

function save(kernel: NyxKernel, body: JsonBody): object {
  const vault = kernel.require<CredentialsVault>('vault')
  const voice = kernel.require<NyxVoiceService>('voice')
  const changes = new Map<string, string>()
  const setting = (field: string, name: string, clear: boolean): void => {
    if (!(field in body) && !clear) return
    const value = text(body[field])
    if (value.length > 128 || /[\r\n\t]/.test(value)) throw new RequestError('Enter a model or voice name of up to 128 characters.')
    changes.set(name, value)
  }

  for (const [sense, field] of [['speak', 'speak'], ['hear', 'listen']] as const) {
    const name = OWN_SERVER[sense]
    const previous = vault.resolve(name)?.trim() ?? ''
    const urlField = field + 'Url'
    if (!(urlField in body)) continue
    if (typeof body[urlField] !== 'string') throw new RequestError(ADDRESS_HINT)
    const url = text(body[urlField])
    if (url && !voice.knows(url)) throw new RequestError(ADDRESS_HINT)
    if (url === '' && previous && vault.listSecretStatus([name])[0]?.source !== 'vault') throw new RequestError('Remove the speech service address from the server environment first.')

    const token = text(body[field + 'Key'])
    const key = SPEECH_KEY[sense]
    const remove = body[field + 'RemoveKey'] === true
    if (token && !acceptsSpeechKey(url, token)) throw new RequestError(KEY_HINT)
    if ((token || remove) && vault.listSecretStatus([key, key + '_URL']).some(item => item.configured && item.source !== 'vault')) {
      throw new RequestError('Remove the speech service key from the server environment first.')
    }
    // Drop the old key before writing a new binding. A partial write must never pair a key with a different server.
    if (url !== previous || token || remove) {
      changes.set(key, token)
      changes.set(key + '_URL', token ? url : '')
    }
    if (url !== previous) changes.set(name, url)
    setting(field + 'Model', SPEECH_MODEL[sense], url !== previous)
    if (sense === 'speak') setting('speakVoice', SPEECH_VOICE, url !== previous)
  }
  for (const [name, value] of changes) {
    if (name === SPEECH_KEY.speak || name === SPEECH_KEY.hear) vault.deleteSecret(name + '_URL')
    if (value === '') vault.deleteSecret(name)
    else vault.setSecret(name, value)
  }
  return {}
}

/** Cancel the upstream request when the owner interrupts or leaves the call. */
function signalFor(res: ServerResponse, timeout: number): AbortSignal {
  const closed = new AbortController()
  res.once('close', () => closed.abort())
  if (res.destroyed) closed.abort()
  return AbortSignal.any([closed.signal, AbortSignal.timeout(timeout)])
}

export function registerVoiceRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  return [
    ...registerRealtimeRoutes(kernel, http),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/nyx/voice', auth: 'required',
      handler: async (req, res) => { await sendJson(res, async () => save(kernel, await readJson(req, 32_768))) },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/voice/transcribe', auth: 'required',
      handler: async (req, res) => {
        const voice = kernel.require<NyxVoiceService>('voice')
        const signal = signalFor(res, 60_000)
        await sendJson(res, async () => {
          if (!voice.canHear()) throw new RequestError('Set up transcription in Settings → Voice.', 409)
          const body = await readJson(req, MAX_RECORDING_BYTES)
          const audio = text(body.audio)
          if (!audio) throw new RequestError('The recording is empty.')
          try {
            return { text: await voice.hear({ bytes: Buffer.from(audio, 'base64'), mimeType: text(body.mimeType) || 'audio/wav' }, { signal }) }
          } catch { throw new RequestError('Transcription failed. Check the service, model and key in Settings → Voice.', 422) }
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/voice/speak', auth: 'required',
      handler: async (req, res) => {
        const signal = signalFor(res, 30_000)
        try {
          const voice = kernel.require<NyxVoiceService>('voice')
          const body = await readJson(req, 32_768)
          const words = text(body.text)
          if (!words || words.length > 2000) throw new RequestError('Send between 1 and 2000 characters for speech.')
          if (!voice.canSpeak()) throw new RequestError('Set up speech output in Settings → Voice.', 409)
          if (req.headers.accept !== 'audio/*') {
            const { mimeType, bytes } = await voice.speak(words, { signal })
            writeJson(res, 200, { ok: true, mimeType, audio: bytes.toString('base64') })
            return
          }
          const { mimeType, chunks } = await voice.speakStream(words, { signal })
          if (!/^audio\/[a-z0-9+.-]+$/i.test(mimeType)) throw new Error('Unsupported audio type')
          for await (const chunk of chunks) {
            signal.throwIfAborted()
            if (!res.headersSent) res.writeHead(200, { 'content-type': mimeType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no' })
            if (!res.write(chunk)) await once(res, 'drain', { signal })
          }
          if (!res.headersSent) throw new Error('No audio')
          res.end()
        } catch (error) {
          if (res.headersSent || res.destroyed) { res.destroy(); return }
          const problem = error instanceof RequestError ? error : new RequestError('Speech output failed. Check the service, model and key in Settings → Voice.', 422)
          writeJson(res, problem.status, { ok: false, error: problem.message })
        }
      },
    }),
  ]
}
