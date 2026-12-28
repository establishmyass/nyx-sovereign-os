import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VOICE_MAKERS } from '../../adapters/src/index.ts'
import { CredentialsVault, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { NyxVoiceService, OWN_SERVER } from '@nyx-os/voice'
import { registerVoiceRoutes, voiceStatus } from '../src/voice-routes.ts'

describe('voice service settings and playback', () => {
  let folder: string
  let kernel: NyxKernel
  let http: NyxHttpServer
  let vault: CredentialsVault
  let env: NodeJS.ProcessEnv
  let url: string
  let handle: (response: ServerResponse) => void
  const requests: { path: string, bearer?: string, body: string }[] = []
  const provider = createServer((req, res) => {
    const parts: Buffer[] = []
    req.on('data', (chunk: Buffer) => parts.push(chunk))
    req.on('end', () => {
      requests.push({ path: req.url ?? '', ...(req.headers.authorization ? { bearer: req.headers.authorization } : {}), body: Buffer.concat(parts).toString() })
      handle(res)
    })
  })
  beforeEach(async () => {
    requests.length = 0
    handle = res => { res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end('some audio') }
    await new Promise<void>(resolve => { provider.listen(0, '127.0.0.1', resolve) })
    url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`
    folder = mkdtempSync(join(tmpdir(), 'nyx-voice-http-'))
    kernel = new NyxKernel()
    env = {}
    vault = new CredentialsVault({ homeDir: folder, env })
    kernel.provide('vault', vault)
    const service = await kernel.mount(new NyxVoiceService())
    for (const maker of VOICE_MAKERS) service.connect(maker)
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'voice-test' })
    registerVoiceRoutes(kernel, http)
    await http.listen()
  })
  afterEach(async () => {
    provider.closeAllConnections()
    await new Promise<void>(resolve => { provider.close(() => resolve()) })
    await http.close()
    await kernel.shutdown()
    rmSync(folder, { recursive: true, force: true })
  })

  const submit = (path: string, body: object, accept = 'application/json') =>
    fetch(http.baseUrl + path, { method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer voice-test', accept } })
  const save = async (body: object): Promise<number> => (await submit('/api/nyx/voice', body)).status
  const speak = (): Promise<Response> => submit('/api/voice/speak', { text: 'Hello.' }, 'audio/*')
  const taskRevision = async (): Promise<string> => {
    const reply = await submit('/api/voice/access', { start: true })
    const data = await reply.json() as { voice: { taskRevision: string } }
    expect(reply.status).toBe(200)
    expect(data.voice.taskRevision).toMatch(/^[a-f0-9-]{36}$/)
    return data.voice.taskRevision
  }

  it('only shares a task revision through a signed-in call handshake', async () => {
    const path = '/api/voice/access'
    expect((await fetch(http.baseUrl + path, { method: 'POST', body: '{"start":true}' })).status).toBe(401)
    expect(await save({ listenUrl: url, speakUrl: url, speakVoice: 'secret-name', speakKey: 'server-key' })).toBe(200)
    const response = await submit(path, { start: true })
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ ok: true, voice: { canListen: true, canSpeak: true, taskRevision: await taskRevision() } })
    expect(voiceStatus(kernel)).not.toHaveProperty('taskRevision')
    expect((await submit(path, { start: true, watch: true })).status).toBe(409)
  })

  it('requires authentication, current task settings and the paired device even when the owner is silent', async () => {
    const path = '/api/voice/access'
    expect((await fetch(http.baseUrl + path, { method: 'POST' })).status).toBe(401)
    expect((await submit(path, {})).status).toBe(409)
    const revision = await taskRevision()
    expect(await (await submit(path, { revision })).json()).toEqual({ ok: true, revision })
    expect((await submit(path, { revision, computerId: 'gone', sessionId: 'one' })).status).toBe(409)
    expect((await configure()).status).toBe(200)
    expect(await taskRevision()).toBe(revision)
    vault.setSecret('OPENAI_API_KEY', 'stand-in')
    expect((await submit(path, { revision })).status).toBe(409)
    expect(requests).toHaveLength(0)
  })

  it('aborts both in-flight uploads on a service switch and never forwards a queued recording or sentence to the replacement', async () => {
    expect(await save({ speakUrl: url + '/old', listenUrl: url + '/old' })).toBe(200)
    let closed = 0
    handle = res => { res.once('close', () => { closed++ }) }
    const revision = await taskRevision()
    const watch = submit('/api/voice/access', { revision, watch: true })
    const media = () => Promise.all([
      submit('/api/voice/transcribe', { audio: 'QQ==', revision }),
      submit('/api/voice/speak', { text: 'Private.', revision }, 'audio/*'),
    ])
    const ongoing = media()
    await vi.waitFor(() => { expect(requests).toHaveLength(2) })
    expect(await save({ speakUrl: url + '/new', listenUrl: url + '/new' })).toBe(200)
    expect((await watch).status).toBe(409)
    expect((await ongoing).map(res => res.status)).toEqual([422, 422])
    await vi.waitFor(() => { expect(closed).toBe(2) })
    expect((await media()).map(res => res.status)).toEqual([409, 409])
    expect(requests.map(req => req.path)).toEqual([expect.stringContaining('/old/'), expect.stringContaining('/old/')])
    handle = res => { res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end('ok') }
    expect((await submit('/api/voice/speak', { text: 'New call.', revision: await taskRevision() })).status).toBe(200)
    expect(requests[2]?.path).toContain('/new/')
  }, 2500)

  it('cuts a long transcription when the signed-in device loses its session', async () => {
    expect(await save({ listenUrl: url })).toBe(200)
    let stopped = false
    handle = res => { res.once('close', () => { stopped = true }) }
    const sending = submit('/api/voice/transcribe', { audio: 'QQ==', revision: await taskRevision() })
    await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    http.disconnect('launch-token')
    await expect(sending).rejects.toThrow()
    await vi.waitFor(() => { expect(stopped).toBe(true) })
    expect(requests).toHaveLength(1)
  }, 2500)

  it('stores each service key only for its own address, even when both services share a host', async () => {
    vault.setSecret('OPENAI_API_KEY', 'provider-key-not-for-local')
    vault.setSecret('SOVEREIGN_PC_LLM_API_KEY', 'pc-key-not-for-speech')
    expect(await save({ listenUrl: url, listenKey: 'hear-only', listenModel: 'test-stt', speakUrl: url, speakKey: 'speak-only', speakModel: 'kokoro', speakVoice: 'af_heart' })).toBe(200)
    const status = voiceStatus(kernel)
    expect(status).toMatchObject({ hasListenKey: true, hasSpeakKey: true, speakVoice: 'af_heart', listenModel: 'test-stt' })
    expect(JSON.stringify(status)).not.toMatch(/hear-only|speak-only|not-for/)
    expect(await (await speak()).text()).toBe('some audio')
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({ model: 'kokoro', voice: 'af_heart', input: 'Hello.' })
    expect(requests[0]?.bearer).toBe('Bearer speak-only')
    handle = res => { res.end('{"text":"hello"}') }
    expect(await (await submit('/api/voice/transcribe', { audio: 'QQ==' })).json()).toMatchObject({ text: 'hello' })
    expect(requests[1]?.bearer).toBe('Bearer hear-only')
    expect(requests[1]?.body).toContain('test-stt')
    handle = res => { res.end('some audio') }
    // A change outside the settings page must also prevent reuse of the old key.
    vault.setSecret(OWN_SERVER.speak, url + '/other')
    await (await speak()).text()
    expect(requests[2]?.bearer).toBeUndefined()
    expect(await save({ speakUrl: url + '/another' })).toBe(200)
    expect(voiceStatus(kernel)).toMatchObject({ hasListenKey: true, listenUrl: url })
    expect(voiceStatus(kernel)).not.toHaveProperty('hasSpeakKey')
    await (await speak()).text()
    expect(requests[3]?.bearer).toBeUndefined()
    expect(await save({ listenUrl: url, listenRemoveKey: true })).toBe(200)
    expect(voiceStatus(kernel)).not.toHaveProperty('hasListenKey')
  })

  it('applies the same transport and binding checks to server-managed keys', async () => {
    const lan = 'http://192.168.0.1:8000/v1'
    Object.assign(env, { SOVEREIGN_TTS_URL: lan, NYX_TTS_API_KEY: 'server-managed', NYX_TTS_API_KEY_URL: lan })
    expect(voiceStatus(kernel)).not.toHaveProperty('hasSpeakKey')
    env.SOVEREIGN_TTS_URL = url
    env.NYX_TTS_API_KEY_URL = url
    expect(voiceStatus(kernel)).toMatchObject({ hasSpeakKey: true })
    expect(await save({ speakUrl: url, speakRemoveKey: true })).toBe(400)
    expect(await save({ speakUrl: url, speakKey: 'replacement' })).toBe(400)
    expect(vault.listVaultKeys()).toEqual([])
    expect(await save({ speakUrl: url, speakModel: 'kokoro' })).toBe(200)
    expect(vault.listVaultKeys()).toEqual(['SOVEREIGN_TTS_MODEL'])
    await (await speak()).text()
    expect(requests[0]?.bearer).toBe('Bearer server-managed')
    vault.setSecret('NYX_TTS_API_KEY_URL', url)
    await (await speak()).text()
    expect(requests[1]?.bearer).toBeUndefined()
  })

  it('blocks an insecure default provider endpoint before making a request', async () => {
    env.OPENAI_API_KEY = 'server-managed'
    env.OPENAI_BASE_URL = 'http://192.168.0.1:8000/v1'
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network request'))
    try {
      await expect(kernel.require<NyxVoiceService>('voice').speak('Hello')).rejects.toThrow('HTTPS or a loopback address')
      expect(network).not.toHaveBeenCalled()
    } finally { network.mockRestore() }
  })

  it('rejects unsafe URLs and secrets before writing anything, and redacts malformed legacy addresses', async () => {
    expect((await fetch(http.baseUrl + '/api/voice/speak', { method: 'POST' })).status).toBe(401)
    expect(await save({ speakUrl: url, listenUrl: 'https://host/path?key=never' })).toBe(400)
    expect(await save({ speakUrl: 'http://192.168.0.1:8000/v1', speakKey: 'secret' })).toBe(400)
    expect(await save({ speakUrl: 'tcp://piper:10200', speakKey: 'secret' })).toBe(400)
    expect(await save({ speakUrl: 'https://voice.example.org/v1', speakKey: 'bad\nkey' })).toBe(400)
    expect(await save({ speakUrl: null })).toBe(400)
    expect(vault.listVaultKeys()).toEqual([])
    vault.setSecret(OWN_SERVER.speak, 'https://user:password@voice.example.org')
    expect(JSON.stringify(voiceStatus(kernel))).not.toContain('password')
    expect((await speak()).status).toBe(422)
    expect(requests).toHaveLength(0)
  })

  it('streams audio before synthesis finishes and cancels the upstream request on interruption', async () => {
    let disconnected = false
    handle = res => {
      res.writeHead(200, { 'content-type': 'audio/mpeg' })
      res.write('first bytes')
      res.once('close', () => { disconnected = true })
    }
    expect(await save({ speakUrl: url })).toBe(200)
    const response = await speak()
    expect(response.headers.get('content-type')).toBe('audio/mpeg')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first bytes')
    await reader.cancel()
    await vi.waitFor(() => expect(disconnected).toBe(true))
  })

  it('never forwards speech on redirect or echoes a provider error body', async () => {
    expect(await save({ speakUrl: url, speakKey: 'just-for-this-service' })).toBe(200)
    handle = res => { res.writeHead(307, { location: '/elsewhere' }); res.end('Bearer just-for-this-service') }
    const rejected = await speak()
    expect(rejected.status).toBe(422)
    expect(await rejected.text()).not.toContain('just-for-this-service')
    expect(requests).toHaveLength(1)
    handle = res => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<b>Oops</b>') }
    expect((await speak()).status).toBe(422)
    handle = res => { res.end() }
    expect((await speak()).status).toBe(422)
  })

  const configure = (address = url, key = 'rt-only-key') =>
    submit('/api/nyx/realtime', { address, voice: 'marin', model: 'speech-test', key })
  const config = () => (voiceStatus(kernel) as { realtime: object }).realtime
  const sdp = [
    'v=0', 'o=- 8755 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 0.0.0.0',
    'a=fingerprint:sha-256 ' + Array.from({ length: 32 }, () => 'AB').join(':'),
    'a=candidate:1 1 udp 123 127.0.0.1 33445 typ host',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', '',
  ].join('\r\n')
  const offer = (body: object = {}) => submit('/api/voice/realtime', { direct: true, ...config(), offer: sdp, ...body })

  it('invalidates the active grant on a vault-only key rotation or removal at the same destination', async () => {
    expect((await configure()).status).toBe(200)
    const old = config()
    expect(await (await offer({ check: true })).json()).toEqual({ ok: true, revision: (old as { revision: string }).revision })
    vault.setSecret('NYX_REALTIME_API_KEY', 'rotated-test-secret')
    expect((await offer({ ...old, check: true })).status).toBe(409)
    const rotated = config()
    expect(rotated).not.toEqual(old)
    expect(JSON.stringify(rotated)).not.toContain('rotated-test-secret')
    vault.deleteSecret('NYX_REALTIME_API_KEY')
    expect((await offer(rotated)).status).toBe(409)
    expect(requests).toHaveLength(0)
  })

  it('wakes an active watch and cancels slow provider signaling immediately on withdrawal', async () => {
    expect((await configure()).status).toBe(200)
    let disconnected = false
    handle = res => { res.once('close', () => { disconnected = true }) }
    const watch = offer({ check: true, watch: true })
    const pending = offer()
    await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    expect((await configure('', '')).status).toBe(200)
    expect((await watch).status).toBe(409)
    expect((await pending).status).toBe(422)
    await vi.waitFor(() => { expect(disconnected).toBe(true) })
    expect(requests).toHaveLength(1)
    expect(config()).toBeUndefined()
  }, 2500)

  it('binds a direct call to an explicit service and model, without history, credentials or tools in the client', async () => {
    vault.setSecret('OPENAI_API_KEY', 'private-openai-key')
    vault.setSecret('NYX_TTS_API_KEY', 'other-speech-key')
    for (const endpoint of ['/api/nyx/realtime', '/api/voice/realtime']) {
      expect((await fetch(http.baseUrl + endpoint, { method: 'POST' })).status).toBe(401)
    }
    expect((await offer()).status).toBe(409)
    expect((await configure()).status).toBe(200)
    expect(config()).toMatchObject({ address: url, voice: 'marin', model: 'speech-test', hasKey: true })
    expect(JSON.stringify(voiceStatus(kernel))).not.toMatch(/rt-only-key|private-openai-key|other-speech-key/)
    expect((await offer({ check: true })).status).toBe(200)
    expect((await offer({ direct: false })).status).toBe(409)
    expect((await offer({ model: 'another' })).status).toBe(409)
    expect((await offer({ offer: sdp.replace('m=audio', 'm=video') })).status).toBe(422)
    expect((await offer({ offer: ' '.repeat(65537) })).status).toBe(400)
    expect(requests).toHaveLength(0)
    handle = res => { res.writeHead(201, { 'content-type': 'application/sdp' }); res.end(sdp) }
    const result = await offer({
      tools: [{ name: 'pay' }], history: 'private notes', model: 'speech-test',
      offer: sdp.replace('c=IN IP4 0.0.0.0', 'c=IN IP6 fd00::42\r\na=rtcp:9 IN IP4 192.168.1.11'),
    })
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(await result.json()).toEqual({ ok: true, answer: sdp })
    expect(requests[0]).toMatchObject({ path: '/v1/realtime/calls', bearer: 'Bearer rt-only-key' })
    expect(requests[0]?.body).toContain('"interrupt_response":true')
    expect(requests[0]?.body).toContain('"tools":[]')
    expect(requests[0]?.body).toContain('"voice":"marin"')
    expect(requests[0]?.body).not.toMatch(/private|pay|other-speech|candidate:|127\.0\.0\.1|fd00::42|192\.168|rt-only-key/)
    const old = config()
    expect((await configure(url + '/new', '')).status).toBe(200)
    expect((await offer(old)).status).toBe(409)
    expect((await offer()).status).toBe(200)
    expect(requests[1]?.bearer).toBeUndefined()
    const latest = config()
    expect((await configure('', '')).status).toBe(200)
    expect(config()).toBeUndefined()
    expect((await offer({ ...latest, check: true })).status).toBe(409)
  })

  it('refuses unsafe endpoints, rebinding, redirects and malformed or untrusted realtime answers', async () => {
    for (const service of ['http://192.168.0.3/v1', 'https://169.254.169.254', 'https://user:pass@voice.test', 'https://voice.test?x=1', 'tcp://127.0.0.1:9000']) {
      expect((await configure(service)).status).toBe(400)
    }
    expect((await configure(url, 'bad\nkey')).status).toBe(400)
    expect(vault.listVaultKeys()).toEqual([])
    expect((await configure()).status).toBe(200)
    for (const invalid of [
      sdp.replace('127.0.0.1 33445', '169.254.169.254 33445'),
      sdp.replace('127.0.0.1 33445', '192.168.0.2 33445'),
      sdp.replace('127.0.0.1 33445', 'unknown.invalid 33445'),
      sdp.replace('127.0.0.1 33445', '::ffff:127.0.0.1 33445'),
      sdp.replace('s=-', 's=rt-only-key'), sdp + 'a=ice-pwd:' + 'a'.repeat(66_000), 'not SDP',
    ]) {
      handle = res => { res.writeHead(200, { 'content-type': 'application/sdp' }); res.end(invalid) }
      const rejected = await offer()
      expect(rejected.status).toBe(422)
      expect(await rejected.text()).not.toContain('rt-only-key')
    }
    handle = res => { res.writeHead(307, { location: '/other' }); res.end('rt-only-key') }
    const response = await offer()
    expect(response.status).toBe(422)
    expect(await response.text()).not.toContain('rt-only-key')
    expect(requests.every(request => request.path === '/v1/realtime/calls')).toBe(true)
    env.NYX_REALTIME_API_KEY_URL = url
    vault.deleteSecret('NYX_REALTIME_API_KEY_URL')
    expect((await configure()).status).toBe(400)
    expect(config()).toMatchObject({ hasKey: false })
  })

  it('rejects paid unmetered calls under a hard cap and a stale answer after changing settings', async () => {
    expect((await configure()).status).toBe(200)
    const router = { hasHardLimit: () => true }
    kernel.provide('router', router)
    expect((await offer()).status).toBe(409)
    expect(requests).toHaveLength(0)
    router.hasHardLimit = () => false
    let pending: ServerResponse | undefined
    handle = res => { pending = res }
    const first = offer()
    await vi.waitFor(() => expect(pending).toBeDefined())
    expect((await offer()).status).toBe(409)
    expect((await configure(url, 'replacement-key')).status).toBe(200)
    pending!.writeHead(200, { 'content-type': 'application/sdp' })
    pending!.end(sdp)
    expect((await first).status).toBe(422)
  })
})
