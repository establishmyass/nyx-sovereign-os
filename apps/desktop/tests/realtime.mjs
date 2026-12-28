/**
 * Run after the server build with "electron tests/realtime.mjs" on an isolated display.
 * Exercise native WebRTC, the authenticated Nyx routes and the web UI with generated tones and a canvas.
 * There is no STUN, external provider, production credential or access to a physical device.
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow } from 'electron'
import { CredentialsVault, NyxHttpServer, NyxKernel } from '../../../packages/kernel/dist/index.js'
import { openaiVoice } from '../../../packages/adapters/dist/voice/openai.js'
import { NyxVoiceService } from '../../../packages/voice/dist/index.js'
import { registerVoiceRoutes, voiceStatus } from '../../../packages/web/dist/voice-routes.js'

const folder = mkdtempSync(join(tmpdir(), 'nyx-rtc-'))
app.setPath('userData', folder)
app.commandLine.appendSwitch('allow-loopback-in-peer-connection')
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
app.commandLine.appendSwitch('disable-background-networking')
app.disableHardwareAcceleration()
app.on('window-all-closed', () => { /* Wait for cleanup and the test result. */ })

// This function runs inside the sandboxed test window alongside the actual client code.
async function device() {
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
}

app.whenReady().then(async () => {
  const kernel = new NyxKernel()
  const http = new NyxHttpServer({ host: '127.0.0.1', port: 0 })
  const win = new BrowserWindow({ show: true, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } })
  const browser = win.webContents
  browser.setAudioMuted(true)
  browser.session.setPermissionRequestHandler((_page, _permission, answer) => answer(false))
  browser.session.setPermissionCheckHandler((contents, permission) => contents === browser && permission === 'media')
  const run = script => browser.executeJavaScript(script, true)
  let negotiations = 0
  const provider = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/realtime/calls')
      const parts = []
      for await (const chunk of req) parts.push(chunk)
      const form = await new Response(Buffer.concat(parts), { headers: { 'content-type': req.headers['content-type'] } }).formData()
      const sdp = form.get('sdp')
      assert(!sdp.includes('candidate:'))
      const answer = await run(`window.reply(${JSON.stringify(sdp)})`)
      res.writeHead(201, { 'content-type': 'application/sdp' })
      res.end(answer)
      negotiations++
    } catch (error) {
      console.error('Local provider failed', error.message)
      res.writeHead(400)
      res.end()
    }
  })

  async function until(label, condition, limit = 100) {
    for (let i = 0; i < limit; i++) {
      if (await run(condition)) { console.log('ok ', label); return }
      await new Promise(done => setTimeout(done, 125))
    }
    if (condition === 'window.hears()') {
      const counts = await run(`Promise.all([caller, other].map(async peer => [...(await peer.getStats()).values()].filter(row => row.type === 'inbound-rtp').map(row => [row.kind, row.bytesReceived, row.totalAudioEnergy])))`)
      console.log('Audio bytes and energy', counts)
    }
    throw new Error(label + ' failed.')
  }

  let status = 1
  try {
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve))
    const address = `http://127.0.0.1:${provider.address().port}/v1`
    kernel.provide('vault', new CredentialsVault({ homeDir: folder, env: {} }))
    const service = await kernel.mount(new NyxVoiceService())
    service.connect(openaiVoice)
    registerVoiceRoutes(kernel, http)
    http.register({ kind: 'exact', path: '/', method: 'GET', auth: 'required', handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<!doctype html><html lang="en"><body>Nyx local call</body></html>')
    } })
    http.register({ kind: 'prefix', path: '/js/', method: 'GET', auth: 'required', handler: (req, res) => {
      if (!/^\/js\/[\w-]+\.js$/.test(req.url)) { res.writeHead(404); res.end(); return }
      const js = readFileSync(new URL('../../../packages/web/app' + req.url, import.meta.url))
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end(js)
    } })
    await http.listen()
    await browser.session.cookies.set({ url: http.baseUrl, name: 'nyx_session', value: http.authToken, httpOnly: true, sameSite: 'strict' })
    await win.loadURL(http.baseUrl)
    await run(`(${device.toString()})()`)
    // Use a second authenticated client for settings so the live call gets no local navigation event.
    const saveService = async address => {
      const response = await fetch(http.baseUrl + '/api/nyx/realtime', {
        method: 'POST', headers: { authorization: 'Bearer ' + http.authToken, 'content-type': 'application/json' },
        body: JSON.stringify({ address, model: 'test', voice: 'tone' }),
      })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).ok, true)
    }
    await saveService(address)
    const start = () => run(`window.start(${JSON.stringify(voiceStatus(kernel).realtime)})`)
    const ready = `window.remote?.readyState === 'open' && document.body.innerText.includes('Connected locally')`
    const stopped = `!input.active && !screenStream.active && caller.connectionState === 'closed' && !document.querySelector('dialog.call')`
    await start()
    await until('native RTC captions arrive through the Nyx call UI', ready)
    await until('both peers exchange audio over loopback', 'window.hears()')
    await run(`document.querySelector('.rt-preview').parentElement.querySelector('button').click()`)
    await until('screen preview stays local', `!document.querySelector('.rt-actions button').hidden && !window.image`)
    await run(`document.querySelector('.rt-actions button').click()`)
    await until('one JPEG arrives on the real data channel', `window.image?.startsWith('data:image/jpeg;base64,') && !screenStream.active`)
    await run('other.close(); output.getTracks()[0].stop(); sink.pause(); sink.srcObject = null')
    await until('peer loss closes media', stopped)
    await start()
    await until('a new call needs a new connection', ready)
    await run(`document.querySelector('.rt-preview').parentElement.querySelector('button').click()`)
    await until('local preview is ready', `!document.querySelector('.rt-actions button').hidden && screenStream.active`)
    await run(`document.querySelectorAll('.rt-actions button')[1].click()`)
    // Override only this renderer's network status. Electron's session emulation alone can leave navigator online.
    browser.debugger.attach('1.3')
    const online = value => browser.debugger.sendCommand('Network.overrideNetworkState', {
      offline: !value, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    })
    await online(false)
    await until('offline ends microphone, sharing and call', stopped)
    await online(true)
    await until('restoring the network leaves capture off', `navigator.onLine && ${stopped}`)
    browser.debugger.detach()
    await run('other.close(); output.getTracks()[0].stop(); sink.pause(); sink.srcObject = null')
    await start()
    await until('a fresh call connects after recovery', ready)
    await run(`document.querySelector('.rt-preview').parentElement.querySelector('button').click()`)
    await until('a fresh preview is ready for sharing', `!document.querySelector('.rt-actions button').hidden && screenStream.active`)
    await run(`document.querySelectorAll('.rt-actions button')[1].click()`)
    // The second frame follows the first watch renewal. Stop well before the next image or watch is due.
    await until('audio and repeated image sharing survive access renewal', `framesReceived >= 2 && input.active && screenStream.active && (${ready})`)
    const before = performance.now()
    await saveService('')
    await until('withdrawing the service stops microphone, sharing and peer', stopped, 16)
    console.log('Service withdrawal observed after', Math.round(performance.now() - before), 'ms')
    await saveService(address)
    await until('restoring the same service leaves both captures off', stopped)
    assert.equal(negotiations, 3)
    await run('other.close(); output.getTracks()[0].stop(); sink.pause(); sink.srcObject = null')
    await start()
    await until('an explicit fresh call works with the restored service', ready)
    // Loss of the authenticated Nyx server must also end a live call with a working media path.
    await http.close()
    await until('server outage ends the call on its next access check', stopped, 220)
    assert.equal(negotiations, 4)
    status = 0
  } catch (error) {
    console.error(error.message)
  } finally {
    win.destroy()
    provider.closeAllConnections()
    provider.close()
    await http.close()
    await kernel.shutdown()
    rmSync(folder, { recursive: true, force: true })
    app.exit(status)
  }
}).catch(error => { console.error(error.message); app.exit(1) })
