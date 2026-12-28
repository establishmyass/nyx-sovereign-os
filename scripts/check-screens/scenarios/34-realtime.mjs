import { createServer } from 'node:http'

export const title = 'A direct voice call keeps tools private and sends only approved screen images'

/** Real SDP and local signaling with synthetic mic, screen and data transport.
 * Do not require ICE network access from browser CI or capture a runner's devices. */
export default async function ({ page, api, until }) {
  let serviceError = ''
  let opened = 0
  const service = createServer(async (req, res) => {
    try {
      if (req.url !== '/v1/realtime/calls' || req.headers.authorization !== 'Bearer dedicated') throw new Error('Unexpected signaling request.')
      const parts = []
      for await (const chunk of req) parts.push(chunk)
      const form = await new Response(Buffer.concat(parts), { headers: { 'content-type': req.headers['content-type'] } }).formData()
      const session = JSON.parse(form.get('session'))
      if (session.model !== 'test-model' || session.audio.output.voice !== 'test-voice' || session.tools.length !== 0) throw new Error('Wrong session.')
      const answer = await page.run(`window.reply(${JSON.stringify(form.get('sdp'))})`)
      opened++
      res.writeHead(201, { 'content-type': 'application/sdp' })
      res.end(answer)
    } catch (error) {
      serviceError = error.message
      res.writeHead(400)
      res.end()
    }
  })
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve))
  const address = `http://127.0.0.1:${service.address().port}/v1`
  try {
    await page.size('phone')
    await page.open('/settings?page=voice')
    await page.press('Direct call service')
    await page.fill('Service address', address)
    await page.fill('Model', 'test-model')
    await page.fill('Voice ID', 'test-voice')
    await page.fill('Service key', 'dedicated')
    await page.press('Save')
    await page.sees('test-model')
    await page.open('/?call=1')
    await page.sees('Direct calls share')
    if (opened !== 0) throw new Error('Opening the menu started a direct call.')
    await page.run(`(() => {
      const audio = new AudioContext()
      const sound = () => {
        const tone = audio.createOscillator()
        const gain = audio.createGain()
        gain.gain.value = .005
        const target = audio.createMediaStreamDestination()
        tone.connect(gain).connect(target)
        tone.start()
        return target.stream
      }
      const canvas = document.createElement('canvas')
      canvas.width = 800
      canvas.height = 450
      const g = canvas.getContext('2d')
      g.fillStyle = '#153c5a'
      g.fillRect(0, 0, 800, 450)
      g.fillStyle = 'white'
      g.font = '30px sans-serif'
      g.fillText('Preview · Research', 80, 128)
      navigator.mediaDevices.getDisplayMedia = async () => {
        const source = window.screenSource = canvas.captureStream(3)
        const frames = setInterval(() => {
          if (!source.active) { clearInterval(frames); return }
          g.fillRect(30, 30, 20, 20)
        }, 100)
        return source
      }
      // Match the synthetic microphone with its own permission state. The host's real
      // microphone remains unavailable, including on headless Linux without devices.
      const original = navigator.permissions.query.bind(navigator.permissions)
      const permission = window.micAccess = Object.assign(new EventTarget(), { state: 'granted' })
      navigator.permissions.query = descriptor => descriptor.name === 'microphone'
        ? Promise.resolve(permission) : original(descriptor)
      navigator.mediaDevices.getUserMedia = async () => window.microphone = sound()
      window.messages = []
      // Construct both session descriptions with Chromium. The in-process data channel records exactly
      // what would reach a provider, even on CI hosts where peer network access is disabled.
      const NativePeer = window.RTCPeerConnection
      window.reply = async offer => {
        const peer = window.other = new NativePeer({ iceServers: [] })
        peer.addTrack(sound().getAudioTracks()[0])
        await peer.setRemoteDescription({ type: 'offer', sdp: offer })
        return (await peer.createAnswer()).sdp + 'a=candidate:1 1 udp 123 127.0.0.1 33333 typ host\\r\\n'
      }
      window.RTCPeerConnection = class extends NativePeer {
        createDataChannel(label) {
          super.createDataChannel(label)
          return window.channel = Object.assign(new EventTarget(), {
            readyState: 'connecting', bufferedAmount: 0,
            send: data => messages.push(JSON.parse(data)),
            receive: data => channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })),
            close: () => { channel.readyState = 'closed' }
          })
        }
        async setRemoteDescription({ type, sdp }) {
          if (type !== 'answer' || !sdp.includes('a=candidate:1 1 udp')) throw new Error('Missing answer.')
          channel.readyState = 'open'
          channel.dispatchEvent(new Event('open'))
        }
      }
    })()`)
    await page.press('Direct call')
    await until('The direct audio connection', async () => {
      if (serviceError) throw new Error(serviceError)
      return page.run('window.channel?.readyState === "open"')
    }, 15)
    await page.press('Mute')
    if (await page.run('microphone.getAudioTracks()[0].enabled')) throw new Error('Mic still enabled.')
    await page.press('Unmute')
    await page.run(`channel.receive({ type: 'response.created', response: { id: 'answer' } }); channel.receive({ type: 'response.output_audio_transcript.delta', response_id: 'answer', delta: 'Tell me what to look at.' })`)
    await page.sees('Tell me what to look at.')
    await page.run(`channel.receive({ type: 'response.function_call_arguments.done', name: 'computer', arguments: '{}' }); channel.receive({ type: 'output_audio_buffer.started', response_id: 'answer' })`)
    await page.press('Interrupt reply')
    if (!await page.run(`messages.length === 2 && messages[0].type === 'response.cancel' && messages[0].response_id === 'answer' && messages[1].type === 'output_audio_buffer.clear'`)) throw new Error('Unexpected command from the provider or failed interruption.')
    await page.run('messages.length = 0')
    await page.press('Preview screen')
    await page.sees('Local preview only')
    if (await page.run('messages.length')) throw new Error('Preview left this device.')
    await page.shot('34-realtime')
    await page.press('Send one image')
    await until('A single image', () => page.run('messages.length === 1 && messages[0].item.content[0].image_url.startsWith("data:image/jpeg;base64,") && !screenSource.active'))
    await page.press('Preview screen')
    await page.press('Share every 4 seconds')
    await until('The first shared frame', () => page.run('messages.length === 2'))
    await page.press('Hang up')
    await until('Stopped all media', () => page.run('!screenSource.active && !microphone.active && channel.readyState === "closed"'))
    await page.run(`void import('/app/js/voice-call.js').then(({ startCall }) => startCall('main'))`)
    await page.press('Direct call')
    await until('A new direct call', () => page.run('channel.readyState === "open" && microphone.active'))
    await page.press('Preview screen')
    await page.sees('Local preview only')
    await page.run(`micAccess.state = 'denied'; micAccess.dispatchEvent(new Event('change'))`)
    await until('Revoking microphone access stops the call and preview', () => page.run('!screenSource.active && !microphone.active && channel.readyState === "closed"'))
    await page.run(`micAccess.state = 'granted'; micAccess.dispatchEvent(new Event('change'))`)
    if (await page.run('microphone.active || screenSource.active || channel.readyState !== "closed"')) throw new Error('Capture restarted without a user gesture.')
    await page.run(`window.nyxDesktop = { openInBrowser: (...args) => { window.handoff = args } }; void import('/app/js/voice-call.js').then(({ startCall }) => startCall('main'))`)
    await page.press('Open in browser')
    await until('The browser receives no session information', () => page.run('window.handoff?.length === 0'))
    await page.run(`delete window.nyxDesktop; window.microphone = undefined; navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { window.grant = () => { window.microphone = new AudioContext().createMediaStreamDestination().stream; resolve(microphone) } }); void import('/app/js/voice-call.js').then(({ startCall }) => startCall('main'))`)
    await page.press('Direct call')
    await until('Pending microphone permission', () => page.run('typeof window.grant === "function"'))
    await page.run(`window.dispatchEvent(new Event('nyx:hidden')); window.grant()`)
    await until('Late permissions cannot restart a hidden call', () => page.run('!microphone.active && channel.readyState === "closed"'))
    if (opened !== 2) throw new Error('Expected a single call.')
  } finally {
    await page.run('window.other?.close()').catch(() => undefined)
    service.closeAllConnections()
    service.close()
    await api('/api/nyx/realtime', { address: '' })
  }
}
