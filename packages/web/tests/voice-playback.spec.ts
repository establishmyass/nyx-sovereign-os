import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { speechAudio } from '../app/js/api.js'
import { openMic, SpeechDetector } from '../app/js/mic.js'
import { sentences, Speaker } from '../app/js/speaker.js'

vi.mock('../app/js/api.js', () => ({ speechAudio: vi.fn(), SignedOutError: class extends Error {} }))

describe('voice playback on a device', () => {
  const request = vi.mocked(speechAudio)
  const local = { voiceURI: 'device', localService: true, lang: 'en' }
  const remote = { voiceURI: 'cloud', localService: false, lang: 'en' }
  const speak = vi.fn((utterance: SpeechSynthesisUtterance) => {
    utterance.onstart?.call(utterance, {} as SpeechSynthesisEvent)
    utterance.onend?.call(utterance, {} as SpeechSynthesisEvent)
  })
  const pause = vi.fn()
  let backup = ''

  beforeEach(() => {
    backup = ''
    speak.mockClear()
    pause.mockClear()
    request.mockReset().mockImplementation(async () => new Response('sound', { headers: { 'content-type': 'audio/wav' } }))
    vi.stubGlobal('localStorage', { getItem: (name: string) => name === 'nyx.voiceBackup' ? backup : null })
    vi.stubGlobal('speechSynthesis', { speak, getVoices: () => [local, remote] })
    vi.stubGlobal('window', { speechSynthesis })
    vi.stubGlobal('SpeechSynthesisUtterance', class {})
    vi.stubGlobal('Audio', class extends EventTarget {
      pause = pause
      onplaying?: () => void
      async play(): Promise<void> { this.onplaying?.() }
      removeAttribute(): void {}
    })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('keeps decimals, Chinese punctuation and long words intact, leaving links and code out', () => {
    expect(sentences('Cost 1.23. 你好！[Read](https://example.org/path) [s1] ```code```')).toEqual(['Cost 1.23.', '你好！', 'Read'])
    const word = 'A'.repeat(319) + '😀' + 'B'.repeat(15)
    const pieces = sentences(word)
    expect(pieces[0]).toHaveLength(319)
    expect(pieces.join('')).toBe(word)
  })

  it('prefetches only one sentence ahead, stops sound and cancels outstanding requests on barge-in', async () => {
    backup = 'device'
    const player = new Speaker('selected-service')
    player.say('First. Second. Third.')
    await vi.waitFor(() => { expect(player.isPlaying).toBe(true) })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls.every(([, , revision]) => revision === 'selected-service')).toBe(true)
    expect(speak).not.toHaveBeenCalled()
    player.stop()
    expect(player.isSpeaking).toBe(false)
    expect(pause).toHaveBeenCalledTimes(1)
    expect(request.mock.calls.every(([, signal]) => signal.aborted)).toBe(true)
    expect(speak).not.toHaveBeenCalled()
  })

  it('never replays an interrupted response even if the old service finishes later', async () => {
    const late = Promise.withResolvers<Response>()
    request.mockReturnValueOnce(late.promise)
    const player = new Speaker()
    const heard = vi.fn()
    player.onPlaying = heard
    player.say('Old answer.')
    player.stop()
    player.say('New answer.')
    await vi.waitFor(() => { expect(heard).toHaveBeenCalledTimes(1) })
    late.resolve(new Response('old sound'))
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(heard).toHaveBeenCalledTimes(1)
    expect(player.isPlaying).toBe(true)
    player.stop()
  })

  it('allows only the specifically selected offline voice as a backup', async () => {
    request.mockRejectedValue(new Error('Service unavailable.'))
    for (const selected of ['', 'cloud', 'device']) {
      backup = selected
      const player = new Speaker()
      player.say('Hello.')
      await vi.waitFor(() => { expect(player.isSpeaking).toBe(false) })
      expect(speak).toHaveBeenCalledTimes(selected === 'device' ? 1 : 0)
    }
    expect(speak.mock.calls[0]?.[0].voice).toEqual(local)
  })

  it('detects speech over playback and ends a pause after 640 ms', () => {
    const detector = new SpeechDetector(640)
    const block = new Float32Array(512)
    for (let n = 0; n < 7; n += 1) expect(detector.add(block, 0.2, true)).toBeUndefined()
    expect(detector.add(block, 0.2, true)?.type).toBe('start')
    for (let n = 0; n < 19; n += 1) expect(detector.add(block, 0)).toBeUndefined()
    expect(detector.add(block, 0)?.type).toBe('end')
  })

  it('releases a microphone that becomes available after hang-up', async () => {
    const stop = vi.fn()
    const controller = new AbortController()
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })
    const opening = openMic(() => undefined, controller.signal)
    controller.abort()
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
    expect(stop).toHaveBeenCalledTimes(1)
  })
})
