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
})
