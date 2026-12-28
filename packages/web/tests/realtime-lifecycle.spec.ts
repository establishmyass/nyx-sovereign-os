import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { call } from '../app/js/api.js'
import { startRealtime } from '../app/js/realtime.js'

vi.mock('../app/js/api.js', () => ({ call: vi.fn() }))
vi.mock('../app/js/i18n.js', () => ({ t: (text: string) => text }))
vi.mock('../app/js/realtime-media.js', () => ({ screenMessage: () => 'sample', readVoiceEvent: vi.fn() }))
vi.mock('../app/js/dom.js', () => ({
  h: (_tag: string, props: { onclick?: () => void }, text?: string) => {
    if (props.onclick && text) clicks.set(text, props.onclick)
    return Object.assign(new EventTarget(), props, { play: vi.fn(), close: vi.fn(), remove: vi.fn(), showModal: vi.fn() })
  },
  iconButton: () => ({}),
  toast: vi.fn(),
}))

const clicks = new Map<string, () => void>()
const config = { revision: 'one', model: 'model', address: 'https://stub.invalid', voice: 'test' }
const granted = { ok: true, revision: config.revision }
const request = vi.mocked(call)
function stream() {
  const track = Object.assign(new EventTarget(), {
    enabled: true, muted: false, readyState: 'live',
    stop() { this.readyState = 'ended' },
  })
  return { track, get active() { return track.readyState === 'live' },
    getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [track] }
}

describe('direct voice lifecycle', () => {
  let mic: ReturnType<typeof stream>
  let screen: ReturnType<typeof stream>
  let remote: ReturnType<typeof stream>
  let navigation: EventTarget
  let route: { href: string }
  let permission: EventTarget & { state: string }
  let watch: ReturnType<typeof Promise.withResolvers<object>>
  let devices: { getUserMedia: () => Promise<typeof mic>, getDisplayMedia: () => Promise<typeof screen> }
  let peer: EventTarget & { iceConnectionState: string }
  const send = vi.fn()
  const close = vi.fn()
  beforeEach(() => {
    clicks.clear()
    send.mockClear()
    close.mockClear()
    mic = stream()
    screen = stream()
    remote = stream()
    navigation = new EventTarget()
    route = { href: '/?bot=one' }
    vi.stubGlobal('navigation', navigation)
    vi.stubGlobal('location', route)
    devices = { getUserMedia: vi.fn(async () => mic), getDisplayMedia: vi.fn(async () => screen) }
    permission = Object.assign(new EventTarget(), { state: 'granted' })
    vi.stubGlobal('navigator', { mediaDevices: devices, permissions: { query: async () => permission } })
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, body: { append: vi.fn() } }))
    vi.stubGlobal('window', globalThis)
    const win = new EventTarget()
    vi.stubGlobal('addEventListener', win.addEventListener.bind(win))
    vi.stubGlobal('Audio', class { pause = vi.fn() })
    const channel = Object.assign(new EventTarget(), { send, close: vi.fn(), bufferedAmount: 0, readyState: 'open' })
    peer = Object.assign(new EventTarget(), {
      iceConnectionState: 'connected',
      createDataChannel: () => channel,
      getReceivers: () => [{ track: remote.track }],
      addTrack: () => expect(mic.track.enabled).toBe(false),
      createOffer: () => ({ sdp: 'offer' }),
      setLocalDescription: vi.fn(),
      setRemoteDescription: () => channel.dispatchEvent(new Event('open')),
      close,
    })
    vi.stubGlobal('RTCPeerConnection', function () { return peer })
    watch = Promise.withResolvers<object>()
    request.mockReset().mockImplementation(async (_path, body) => {
      if (body && 'watch' in body && body.watch) return watch.promise
      return body && 'offer' in body ? { ok: true, answer: 'answer' } : granted
    })
  })
  afterEach(() => {
    clicks.get('Hang up')?.()
    vi.unstubAllGlobals()
  })

  it('requires a positive response for the expected service before asking for a microphone', async () => {
    for (const reply of [{}, { ok: true }, { ok: true, revision: 'old' }]) {
      request.mockResolvedValueOnce(reply)
      await startRealtime(config)
    }
    expect(devices.getUserMedia).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(3)
  })

  it('stops a late microphone grant after settings were revoked while waiting for permission', async () => {
    const pending = Promise.withResolvers<typeof mic>()
    devices.getUserMedia = vi.fn(() => pending.promise)
    const starting = startRealtime(config)
    await vi.waitFor(() => { expect(devices.getUserMedia).toHaveBeenCalled() })
    watch.reject(new Error('Revoked'))
    await vi.waitFor(() => { expect(close).toHaveBeenCalledOnce() })
    pending.resolve(mic)
    await starting
    expect(mic.active).toBe(false)
    expect(request.mock.calls.some(([, body]) => body && 'offer' in body)).toBe(false)
  })

  it.each(['permission', 'mute', 'ICE', 'revocation', 'empty proxy response', 'image denial', 'bot switch', 'freeze'])('releases all tracks on %s', async reason => {
    await startRealtime(config)
    await clicks.get('Preview screen')?.()
    if (reason === 'image denial') request.mockResolvedValueOnce({})
    clicks.get('Share every 4 seconds')?.()
    if (reason !== 'image denial') await vi.waitFor(() => { expect(send).toHaveBeenCalledOnce() })
    switch (reason) {
      case 'bot switch':
        route.href = '/?bot=two'
        navigation.dispatchEvent(new Event('currententrychange'))
        break
      case 'freeze': document.dispatchEvent(new Event('freeze')); break
      case 'permission':
        permission.state = 'prompt'
        permission.dispatchEvent(new Event('change'))
        break
      case 'mute': mic.track.dispatchEvent(new Event('mute')); break
      case 'ICE':
        peer.iceConnectionState = 'disconnected'
        peer.dispatchEvent(new Event('iceconnectionstatechange'))
        break
      case 'revocation': watch.reject(new Error('Revoked')); break
      case 'empty proxy response': watch.resolve({}); break
    }
    await vi.waitFor(() => { expect(close).toHaveBeenCalledOnce() })
    expect(screen.active || mic.active || remote.active).toBe(false)
    expect(send).toHaveBeenCalledTimes(reason === 'image denial' ? 0 : 1)
  })

  it('discards late image approval after stopping and opening a new preview', async () => {
    await startRealtime(config)
    await clicks.get('Preview screen')?.()
    const grant = Promise.withResolvers<object>()
    request.mockReturnValueOnce(grant.promise)
    clicks.get('Send one image')?.()
    const pending = request.mock.calls.at(-1)?.[2]
    expect(pending?.aborted).toBe(false)
    clicks.get('Stop sharing')?.()
    expect(pending?.aborted).toBe(true)
    expect(screen.active).toBe(false)
    screen = stream()
    await clicks.get('Preview screen')?.()
    grant.resolve(granted)
    await grant.promise
    await Promise.resolve()
    expect(send).not.toHaveBeenCalled()
    expect(screen.active && mic.active).toBe(true)
  })

  it('does not send an approved frame after its one-minute share window even if timers were delayed', async () => {
    await startRealtime(config)
    await clicks.get('Preview screen')?.()
    const grant = Promise.withResolvers<object>()
    request.mockReturnValueOnce(grant.promise)
    clicks.get('Share every 4 seconds')?.()
    const performanceBefore = performance.now()
    vi.stubGlobal('performance', { now: () => performanceBefore + 60_001 })
    grant.resolve(granted)
    await vi.waitFor(() => { expect(screen.active).toBe(false) })
    expect(send).not.toHaveBeenCalled()
    expect(mic.active).toBe(true)
  })
})
