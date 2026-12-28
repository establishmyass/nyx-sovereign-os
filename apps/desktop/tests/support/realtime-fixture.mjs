import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { NyxAuthService, totpCode, totpStep } from '../../../../packages/auth/dist/index.js'

// Use two real device sessions for one disposable owner. Only the OTP clock is advanced.
// Keep the HttpOnly cookies and all setup material out of page scripts and logs.
export async function testAccount(kernel, http) {
  let clock = Date.now()
  kernel.provide('http', http)
  const auth = await kernel.mount(new NyxAuthService({ now: () => clock }))
  const { draftId, secret } = auth.beginLocalSetup()
  const password = randomUUID()
  const nextCode = () => totpCode(secret, totpStep(clock += 30_000))
  await auth.completeLocalSetup({ draftId, password, code: nextCode() })
  const post = async (path, body, cookie) => {
    const response = await fetch(http.baseUrl + path, {
      method: 'POST', redirect: 'error', body: JSON.stringify(body),
      headers: { origin: http.baseUrl, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    })
    const result = await response.json()
    return { status: response.status, result, headers: response.headers }
  }
  const signIn = async deviceName => {
    const { status, result, headers } = await post('/api/auth/sign-in', { deviceName, password, code: nextCode() })
    assert.equal(status, 200, 'Test device sign-in failed')
    const cookie = headers.get('set-cookie')?.split(';')[0]
    assert(cookie?.startsWith('nyx_session=') && result.device?.id, 'Missing test session')
    return { id: result.device.id, cookie, post: (path, body) => post(path, body, cookie) }
  }
  return signIn
}

// This function runs inside the sandboxed test window alongside the actual client code.
export async function device() {
  const { startRealtime } = await import('/js/realtime.js')
  const audio = new AudioContext()
  await audio.resume()
  function tone(frequency) {
    const oscillator = audio.createOscillator()
    const target = audio.createMediaStreamDestination()
    oscillator.frequency.value = frequency
    oscillator.connect(target)
    oscillator.start()
    return target.stream
  }
  navigator.mediaDevices.getUserMedia = async () => window.input = tone(330)
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 360
    const g = canvas.getContext('2d')
    const screen = window.screenStream = canvas.captureStream(3)
    const drawing = setInterval(() => {
      if (!screen.active) { clearInterval(drawing); return }
      g.fillStyle = '#075896'
      g.fillRect(0, 0, 640, 360)
      g.fillStyle = '#fff'
      g.fillText('Synthetic screen', 20, 20)
    }, 100)
    return screen
  }
  window.start = startRealtime
  // Keep references for browser-provided packet and signal statistics. No transport methods are replaced.
  const NativePeer = window.RTCPeerConnection
  window.RTCPeerConnection = class extends NativePeer {
    constructor(...args) { super(...args); window.caller = this }
  }
  window.reply = async offer => {
    const other = window.other = new NativePeer({ iceServers: [] })
    other.ontrack = ({ track }) => {
      const sink = window.sink = new Audio()
      sink.srcObject = new MediaStream([track])
      void sink.play()
    }
    window.output = tone(440)
    other.addTrack(output.getAudioTracks()[0])
    other.ondatachannel = ({ channel }) => {
      window.remote = channel
      window.image = undefined
      window.framesReceived = 0
      channel.onmessage = ({ data }) => {
        window.image = JSON.parse(data).item?.content[0]?.image_url
        if (window.image?.startsWith('data:image/jpeg;base64,')) window.framesReceived++
      }
      channel.onopen = () => {
        channel.send(JSON.stringify({ type: 'response.created', response: { id: 'hello' } }))
        channel.send(JSON.stringify({ type: 'response.output_audio_transcript.delta', response_id: 'hello', delta: 'Connected locally' }))
      }
    }
    await other.setRemoteDescription({ type: 'offer', sdp: offer })
    await other.setLocalDescription(await other.createAnswer())
    for (let i = 0; other.iceGatheringState !== 'complete' && i < 40; i++) await new Promise(done => setTimeout(done, 50))
    // Offer the test client only this machine's loopback transport.
    const lines = other.localDescription.sdp.split('\r\n').filter(line => !line.startsWith('a=candidate:') || line.includes(' 127.0.0.1 '))
    if (!lines.some(line => line.startsWith('a=candidate:'))) throw new Error('No loopback ICE transport.')
    return lines.join('\r\n')
  }
  window.hears = async () => {
    const both = await Promise.all([caller.getStats(), other.getStats()])
    return both.every(stats => [...stats.values()].some(row =>
      row.type === 'inbound-rtp' && row.kind === 'audio' && row.bytesReceived > 0 && row.totalAudioEnergy > 0))
  }
  window.bytes = async () => Promise.all([caller, other].map(async peer =>
    [...(await peer.getStats()).values()].find(row => row.type === 'inbound-rtp' && row.kind === 'audio')?.bytesReceived ?? 0))
}
