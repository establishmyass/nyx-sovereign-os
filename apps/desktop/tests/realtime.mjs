/**
 * Run after the server build with "electron tests/realtime.mjs" on an isolated display.
 * Exercise native WebRTC, the authenticated Nyx routes and the web UI with generated tones and a canvas.
 * There is no STUN, external provider, production credential or access to a physical device.
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow } from 'electron'
import { NyxAuthService, totpCode, totpStep } from '../../../packages/auth/dist/index.js'
import { CredentialsVault, NyxHttpServer, NyxKernel } from '../../../packages/kernel/dist/index.js'
import { openaiVoice } from '../../../packages/adapters/dist/voice/openai.js'
import { NyxVoiceService } from '../../../packages/voice/dist/index.js'
import { registerVoiceRoutes, voiceStatus } from '../../../packages/web/dist/voice-routes.js'

const folder = mkdtempSync(join(tmpdir(), 'nyx-rtc-'))
app.setPath('userData', folder)
app.commandLine.appendSwitch('allow-loopback-in-peer-connection')
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost')
app.disableHardwareAcceleration()
app.on('window-all-closed', () => { /* Wait for cleanup and the test result. */ })

// Use two real device sessions for one disposable owner. Only the OTP clock is advanced.
// Keep the HttpOnly cookies and all setup material out of page scripts and logs.
async function testAccount(kernel, http) {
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
  window.bytes = async () => Promise.all([caller, other].map(async peer =>
    [...(await peer.getStats()).values()].find(row => row.type === 'inbound-rtp' && row.kind === 'audio')?.bytesReceived ?? 0))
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
      if (await (typeof condition === 'function' ? condition() : run(condition))) { console.log('ok ', label); return }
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
    const signIn = await testAccount(kernel, http)
    const service = await kernel.mount(new NyxVoiceService())
    service.connect(openaiVoice)
    registerVoiceRoutes(kernel, http)
    http.register({ kind: 'exact', path: '/', method: 'GET', auth: 'required', handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<!doctype html><html lang="en"><body>Nyx local call<script src="/js/db.js"></script></body></html>')
    } })
    http.register({ kind: 'prefix', path: '/js/', method: 'GET', auth: 'required', handler: (req, res) => {
      if (!/^\/js\/[\w-]+\.js$/.test(req.url)) { res.writeHead(404); res.end(); return }
      const js = readFileSync(new URL('../../../packages/web/app' + req.url, import.meta.url))
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end(js)
    } })
    await http.listen()
    const callerDevice = await signIn('Local caller')
    const owner = await signIn('Local controller')
    assert(callerDevice.id !== owner.id && callerDevice.cookie !== owner.cookie, 'Sign-ins must be independent')
    console.log('ok  separate password and TOTP sign-ins issued independent device sessions')
    const openCaller = async session => {
      await browser.session.cookies.set({ url: http.baseUrl, name: 'nyx_session', value: session.cookie.slice('nyx_session='.length), httpOnly: true, sameSite: 'strict' })
      await win.loadURL(http.baseUrl)
      await run(`(${device.toString()})()`)
    }
    await openCaller(callerDevice)
    const saveService = async address => {
      const response = await owner.post('/api/nyx/realtime', { address, model: 'test', voice: 'tone' })
      assert.equal(response.status, 200)
      assert.equal(response.result.ok, true)
    }
    await saveService(address)
    const start = () => run(`window.start(${JSON.stringify(voiceStatus(kernel).realtime)})`)
    const ready = `window.remote?.readyState === 'open' && document.body.innerText.includes('Connected locally')`
    const stopped = `!input.active && !screenStream.active && caller.connectionState === 'closed' && !document.querySelector('dialog.call')`
    const preview = async label => {
      await run(`document.querySelector('.rt-preview').parentElement.querySelector('button').click()`)
      await until(label, `!document.querySelector('.rt-actions button').hidden && screenStream.active && input.active && !framesReceived`)
    }
    const closeRemote = () => run('other.close(); output.getTracks()[0].stop(); sink.pause(); sink.srcObject = null')
    await start()
    await until('native RTC captions arrive through the Nyx call UI', ready)
    await until('both peers exchange audio over loopback', 'window.hears()')
    await run(`document.querySelector('.rt-preview').parentElement.querySelector('button').click()`)
    await until('screen preview stays local', `!document.querySelector('.rt-actions button').hidden && !window.image`)
    await run(`document.querySelector('.rt-actions button').click()`)
    await until('one JPEG arrives on the real data channel', `window.image?.startsWith('data:image/jpeg;base64,') && !screenStream.active`)
    await closeRemote()
    await until('peer loss closes media', stopped)
    await start()
    await until('a new call needs a new connection', ready)
    await preview('local preview is ready')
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
    await closeRemote()
    await start()
    await until('a fresh call connects after recovery', ready)
    await preview('a fresh preview is ready for sharing')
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
    await closeRemote()
    await start()
    await until('an explicit fresh call works with the restored service', ready)
    await preview('screen preview is active before stalling authorization')

    // Hold only the browser's next Nyx access requests. The RTC peers remain online and
    // the media transport, browser fetch implementation and client timers stay untouched.
    let stalled = 0
    let imagePending = false
    const paused = (_event, method, params) => {
      if (method !== 'Fetch.requestPaused') return
      const body = JSON.parse(params.request.postData || '{}')
      if (body.check && body.watch) stalled ||= performance.now()
      if (body.check && body.watch === false) imagePending = true
    }
    browser.debugger.attach('1.3')
    browser.debugger.on('message', paused)
    try {
      await browser.debugger.sendCommand('Fetch.enable', { patterns: [{ urlPattern: http.baseUrl + '/api/voice/realtime', requestStage: 'Request' }] })
      await until('the next authorization renewal is held without disconnecting RTC', () => stalled > 0, 48)
      const prior = await run('window.bytes()')
      // Request the image late in the seven-second renewal window. Its own 3.5-second
      // deadline must not be the timeout responsible for closing this call.
      await new Promise(resolve => setTimeout(resolve, Math.max(0, stalled + 5000 - performance.now())))
      const current = await run('window.bytes()')
      assert(current.length === 2 && current.every((bytes, i) => bytes > prior[i]), 'Bidirectional RTP stalled')
      assert(await run(`navigator.onLine && input.active && screenStream.active && (${ready})`))
      console.log('ok  audio bytes increased on both peers while access renewal was silent')
      await run(`document.querySelector('.rt-actions button').click()`)
      await until('the selected image is also waiting for its own permission', () => imagePending, 10)
      await until('silent renewal timeout closes microphone, screen and peer', stopped, 36)
      const elapsed = performance.now() - stalled
      assert(elapsed >= 6500 && elapsed < 8400, 'Unexpected authorization timeout')
      console.log('Silent authorization timeout observed after', Math.round(elapsed), 'ms')
    } finally {
      await browser.debugger.sendCommand('Fetch.disable')
      browser.debugger.off('message', paused)
      browser.debugger.detach()
    }
    assert(await run(`fetch('/api/voice/access', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"start":true}' }).then(r => r.ok)`))
    await until('access recovery sends no pending image and does not reopen media',
      `navigator.onLine && !framesReceived && remote.readyState === 'closed' && (${stopped})`)
    assert.equal(negotiations, 4)
    await closeRemote()

    // A second device removes the current login through the real owner API. The caller
    // receives no local sign-out event from the harness and its network is still online.
    await start()
    await until('the same device can start a new call after network recovery', ready)
    await preview('both captures are live before removing the caller device')
    await run(`document.querySelectorAll('.rt-actions button')[1].click()`)
    await until('an explicitly approved JPEG reaches the peer before removal', `framesReceived === 1 && screenStream.active && input.active`)
    // A 401 can redirect immediately. Hold just the sign-in navigation until the page
    // proves it released capture itself, independently of the browser's unload cleanup.
    const holdRedirect = event => {
      if (new URL(event.url).pathname === '/sign-in') event.preventDefault()
    }
    browser.on('will-navigate', holdRedirect)
    const removing = performance.now()
    const removed = await owner.post('/api/auth/devices/remove', { id: callerDevice.id })
    assert.equal(removed.status, 200)
    assert.equal(removed.result.ok, true)
    await until('the controller removes the caller session and all media stops', stopped, 20)
    console.log('Device revocation observed after', Math.round(performance.now() - removing), 'ms')
    assert.equal((await callerDevice.post('/api/voice/access', { start: true })).status, 401)
    assert.equal((await owner.post('/api/voice/access', { start: true })).status, 200)
    await until('the revoked device cannot keep sending images and the controller remains signed in',
      `framesReceived === 1 && remote.readyState === 'closed' && navigator.onLine && (${stopped})`)
    browser.off('will-navigate', holdRedirect)
    await closeRemote()
    await win.loadURL(http.baseUrl)
    await until('reloading the removed device opens sign-in without capturing media',
      `location.pathname === '/sign-in' && !window.input && !window.screenStream && !document.querySelector('dialog.call')`)
    assert.equal(negotiations, 5)
    await openCaller(await signIn('Local caller reconnected'))
    assert(await run(`!window.input && !window.screenStream && !document.querySelector('dialog.call')`))
    await start()
    await until('a new password and TOTP sign-in allows a fresh explicit call', ready)
    await preview('both captures are live before server shutdown')
    // Loss of the authenticated Nyx server must also end a live call with a working media path.
    await http.close()
    await until('server outage ends the call on its next access check', stopped, 220)
    assert.equal(negotiations, 6)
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
