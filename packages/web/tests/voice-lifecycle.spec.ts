import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { call } from '../app/js/api.js'
import { startCall } from '../app/js/voice-call.js'

vi.mock('../app/js/api.js', () => ({
  call: vi.fn(), newKey: () => 'one', timeZone: () => 'UTC',
  speechAudio: vi.fn(), SignedOutError: class extends Error {},
}))
vi.mock('../app/js/chats.js', () => ({ botOf: () => '', helperOf: () => undefined }))
vi.mock('../app/js/computers.js', () => ({ computerStrip: () => ({ close: closeComputer }) }))
vi.mock('../app/js/face.js', () => ({
  face: () => ({ style: { setProperty: vi.fn() }, classList: { toggle: vi.fn() } }),
  herName: () => 'Nyx', setMood: vi.fn(),
}))
vi.mock('../app/js/questions.js', () => ({}))
vi.mock('../app/js/i18n.js', () => ({ t: (text: string) => text, currentLang: () => 'en' }))
vi.mock('../app/js/dom.js', () => ({
  h: (_tag: string, props: { onclick?: () => void }, text?: string) => {
    if (text === 'Hang up') finish = props.onclick
    return { ...props, querySelector: () => null, replaceChildren: vi.fn(), close: vi.fn(), remove: vi.fn(), showModal: vi.fn() }
  },
  iconButton: () => ({}), toast: vi.fn(),
}))

const calls = vi.mocked(call)
const closeComputer = vi.fn()
const stop = vi.fn()
const release = vi.fn()
const getMic = vi.fn()
const abortRecognition = vi.fn()
const startRecognition = vi.fn()
const revision = 'initial'
const accepted = { ok: true, revision }
let finish: (() => void) | undefined

describe('voice task lifetime', () => {
  let win: EventTarget
  let input: EventTarget
  let permission: EventTarget & { state: string }
  let watch: ReturnType<typeof Promise.withResolvers<object>>
  let recording: ReturnType<typeof Promise.withResolvers<object>>
  let port: { onmessage?: ((event: { data: Float32Array }) => void) | null }
  let canListen: boolean
  let recognition: { onerror?: (event: { error: string }) => void, onend?: () => void }

  beforeEach(() => {
    vi.clearAllMocks()
    finish = undefined
    canListen = true
    win = new EventTarget()
    input = Object.assign(new EventTarget(), { stop, readyState: 'live', muted: false, enabled: true })
    permission = Object.assign(new EventTarget(), { state: 'granted' })
    watch = Promise.withResolvers<object>()
    recording = Promise.withResolvers<object>()
    port = {}
    getMic.mockResolvedValue({ getTracks: () => [input], getAudioTracks: () => [input] })
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, body: { append: vi.fn() }, querySelector: () => null }))
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: getMic }, permissions: { query: async () => permission },
      wakeLock: { request: async () => ({ release }) },
    })
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('location', { href: '/?bot=one' })
    vi.stubGlobal('addEventListener', win.addEventListener.bind(win))
    vi.stubGlobal('localStorage', { getItem: () => null })
    vi.stubGlobal('AudioContext', class {
      audioWorklet = { addModule: async () => undefined }
      createMediaStreamSource() { return { connect: vi.fn() } }
      async resume() {}
      async close() {}
    })
    vi.stubGlobal('AudioWorkletNode', class { port = port })
    vi.stubGlobal('SpeechRecognition', function () {
      recognition = {}
      return Object.assign(recognition, { start: startRecognition, abort: abortRecognition })
    })
    calls.mockReset().mockImplementation(async (path, body) => {
      if (path === '/api/voice/access' && body && 'start' in body && body.start) return { ok: true, voice: { canListen, canSpeak: false, taskRevision: revision } }
      if (path === '/api/computers') return { isAllowed: true, computers: [{ id: 'pc', name: 'Test', isOnline: true }] }
      if (path === '/api/voice/access') return body && 'watch' in body && body.watch ? watch.promise : accepted
      if (path === '/api/voice/transcribe') return recording.promise
      if (path === '/api/messages') return { ok: true, runId: 'test' }
      throw new Error('Unexpected request.')
    })
  })
  afterEach(() => { finish?.(); vi.unstubAllGlobals() })

  it.each(['offline', 'nyx:signed-out', 'freeze', 'permission', 'mute', 'ended', 'empty response', 'device lost'])('stops recording and discards late transcripts on %s', async reason => {
    await startCall('one', 'pc')
    expect(calls.mock.calls.find(([, body]) => body && 'watch' in body && body.watch)?.[1]).toMatchObject({ revision, sessionId: 'one', computerId: 'pc' })
    for (let index = 0; index < 36; index++) port.onmessage?.({ data: new Float32Array(512).fill(index < 12 ? 0.2 : 0) })
    const sending = calls.mock.calls.at(-1)
    expect(sending?.[0]).toBe('/api/voice/transcribe')
    expect(sending?.[1]).toMatchObject({ revision })
    switch (reason) {
      case 'permission':
        permission.state = 'prompt'
        permission.dispatchEvent(new Event('change'))
        break
      case 'device lost': watch.reject(new Error('Computer offline')); break
      case 'empty response': watch.resolve({}); break
      case 'freeze': document.dispatchEvent(new Event('freeze')); break
      case 'mute':
      case 'ended': input.dispatchEvent(new Event(reason)); break
      default: win.dispatchEvent(new Event(reason))
    }
    await vi.waitFor(() => { expect(stop).toHaveBeenCalledOnce() })
    expect(port.onmessage).toBeNull()
    expect(sending?.[2]?.aborted).toBe(true)
    expect(closeComputer).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
    recording.resolve({ text: 'late' })
    await recording.promise
    await Promise.resolve()
    expect(calls.mock.calls.some(([path]) => path === '/api/messages')).toBe(false)
  })

  it('ignores an old preflight after leaving and returning to the same conversation', async () => {
    const waiting = Promise.withResolvers<object>()
    calls.mockReturnValueOnce(waiting.promise)
    const pending = startCall('one')
    win.dispatchEvent(new Event('nyx:go'))
    waiting.resolve({ ok: true, voice: { canListen: true, canSpeak: false, taskRevision: revision } })
    await pending
    expect(getMic).not.toHaveBeenCalled()
  })

  it('does not fall back to browser recognition or legacy settings after a failed handshake', async () => {
    const voice = { canListen: false, canSpeak: false, taskRevision: revision }
    for (const reply of [new Error('offline'), new Error('signed out'), {}, { voice }, { ok: true, voice: { ...voice, taskRevision: '' } },
      { ok: true, voice: { ...voice, realtime: {} } }]) {
      calls.mockClear()
      if (reply instanceof Error) calls.mockRejectedValueOnce(reply)
      else calls.mockResolvedValueOnce(reply)
      await expect(startCall('one')).rejects.toThrow()
      expect(calls.mock.calls.map(([path]) => path)).toEqual(['/api/voice/access'])
    }
    expect(getMic).not.toHaveBeenCalled()
    expect(startRecognition).not.toHaveBeenCalled()
  })

  it('stops immediately when the bot view closes in a browser without the Navigation API', async () => {
    await startCall('one')
    location.href = '/?bot=two'
    win.dispatchEvent(new Event('nyx:chat-closed'))
    expect(stop).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
  })

  it('requires a current speech grant again before submitting recognized text', async () => {
    await startCall('one')
    for (let index = 0; index < 36; index++) port.onmessage?.({ data: new Float32Array(512).fill(index < 12 ? 0.2 : 0) })
    calls.mockResolvedValueOnce({ ok: true, revision: 'replaced' })
    recording.resolve({ text: 'first request' })
    await vi.waitFor(() => { expect(stop).toHaveBeenCalledOnce() })
    expect(calls.mock.calls.some(([path]) => path === '/api/messages')).toBe(false)
  })

  it('sends a recognized yes as a revision-bound message, never as an approval', async () => {
    vi.stubGlobal('EventSource', class extends EventTarget { close() {} })
    await startCall('one', 'pc')
    for (let index = 0; index < 36; index++) port.onmessage?.({ data: new Float32Array(512).fill(index < 12 ? 0.2 : 0) })
    recording.resolve({ text: 'yes' })
    await vi.waitFor(() => {
      expect(calls).toHaveBeenCalledWith('/api/messages', expect.objectContaining({ text: 'yes', revision, sessionId: 'one', computerId: 'pc', spoken: true }), expect.any(AbortSignal))
    })
    expect(calls.mock.calls.some(([path]) => path.includes('/approvals/') || path.includes('/drafts/'))).toBe(false)
  })

  it.each(['audio-capture', 'network', 'not-allowed'])('does not reopen browser recognition after %s', async error => {
    canListen = false
    await startCall('one')
    const lateEnd = recognition.onend
    recognition.onerror?.({ error })
    expect(abortRecognition).toHaveBeenCalledOnce()
    expect(recognition.onend).toBeNull()
    lateEnd?.()
    expect(startRecognition).toHaveBeenCalledOnce()
    expect(getMic).not.toHaveBeenCalled()
  })
})
