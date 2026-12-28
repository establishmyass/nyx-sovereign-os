/**
 * Two live calls from separate browser partitions on an isolated display.
 * The local peer for each call receives generated tones and canvas frames only.
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow } from 'electron'
import { testAccount, device } from './support/realtime-fixture.mjs'
import { CredentialsVault, NyxHttpServer, NyxKernel } from '../../../packages/kernel/dist/index.js'
import { openaiVoice } from '../../../packages/adapters/dist/voice/openai.js'
import { NyxVoiceService } from '../../../packages/voice/dist/index.js'
import { registerVoiceRoutes } from '../../../packages/web/dist/voice-routes.js'

const folder = mkdtempSync(join(tmpdir(), 'nyx-rtc-devices-'))
app.setPath('userData', folder)
app.commandLine.appendSwitch('allow-loopback-in-peer-connection')
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost')
app.disableHardwareAcceleration()
app.on('window-all-closed', () => { /* Finish cleanup before exit. */ })

const ready = `window.remote?.readyState === 'open' && input.active && document.body.innerText.includes('Connected locally')`
const stopped = `!input.active && !screenStream.active && caller.connectionState === 'closed' &&
  remote.readyState === 'closed' && !document.querySelector('dialog.call')`

function windowFor(partition, x) {
  const win = new BrowserWindow({
    x, y: 0, width: 480, height: 650,
    webPreferences: { partition, sandbox: true, nodeIntegration: false, contextIsolation: true },
  })
  const page = win.webContents
  page.setAudioMuted(true)
  page.session.setPermissionRequestHandler((_page, _permission, answer) => answer(false))
  page.session.setPermissionCheckHandler((contents, permission) => contents === page && permission === 'media')
  const run = script => page.executeJavaScript(script, true)
  const until = async (label, script, timeout = 12_000) => {
    const end = performance.now() + timeout
    do {
      if (await run(script)) { console.log('ok ', partition, label); return }
      await delay(100)
    } while (performance.now() < end)
    throw new Error(partition + ' ' + label + ' failed.')
  }
  const login = async (url, session) => {
    await page.session.cookies.set({ url, name: 'nyx_session', value: session.cookie.slice('nyx_session='.length), httpOnly: true, sameSite: 'strict' })
    await win.loadURL(url)
    await run(`(${device.toString()})()`)
    await until('sign-in alone does not start media', `!document.hidden && !window.input && !window.screenStream && !document.querySelector('dialog.call')`)
  }
  // Use this window's own HttpOnly session for the control request and for checking access.
  const post = (path, body) => run(`fetch(${JSON.stringify(path)}, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(${JSON.stringify(body)})
  }).then(async r => {
    if (r.ok && (await r.json()).ok !== true) throw new Error('Missing confirmation from the server.')
    return r.status
  })`)
  const preview = async () => {
    await run(`document.querySelector('.rt-preview').parentElement.querySelector('button').click()`)
    await until('preview stays local', `screenStream.active && !document.querySelector('.rt-actions button').hidden && framesReceived === 0`)
  }
  const share = () => run(`document.querySelectorAll('.rt-actions button')[1].click()`)
  return { win, page, run, login, until, post, preview, share }
}

app.whenReady().then(async () => {
  const kernel = new NyxKernel()
  const http = new NyxHttpServer({ host: '127.0.0.1', port: 0 })
  const a = windowFor('caller-A', 0)
  const b = windowFor('caller-B', 490)
  // Nyx accepts one offer at a time. Keep both peer connections alive once negotiated.
  let negotiating
  let negotiations = 0
  const provider = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/realtime/calls')
      assert(!req.headers.cookie && !req.headers.authorization && negotiating)
      const parts = []
      for await (const part of req) parts.push(part)
      const form = await new Response(Buffer.concat(parts), { headers: { 'content-type': req.headers['content-type'] } }).formData()
      const offer = form.get('sdp')
      assert(!offer.includes('candidate:'))
      const answer = await negotiating.run(`window.reply(${JSON.stringify(offer)})`)
      negotiations++
      res.writeHead(201, { 'content-type': 'application/sdp' })
      res.end(answer)
    } catch (error) {
      console.error('Loopback provider failed', error.message)
      res.writeHead(400)
      res.end()
    }
  })
  const connect = async (client, caption) => {
    negotiating = client
    try {
      await client.run(`fetch('/api/voice/access', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"start":true}' })
        .then(r => r.json()).then(data => window.start(data.voice.realtime))`)
    } finally { negotiating = undefined }
    await client.until('native channel opens and both peers receive audio energy', `(${ready}) && window.hears()`)
    await client.run(`remote.send(JSON.stringify({ type: 'response.output_audio_transcript.delta', response_id: 'hello', delta: ${JSON.stringify(caption)} }))`)
    await client.until('own caption arrives', `document.body.innerText.includes(${JSON.stringify(caption)})`)
    await client.preview()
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
      res.end('<!doctype html><html lang="en"><body>Local call<script src="/js/db.js"></script></body></html>')
    } })
    http.register({ kind: 'prefix', path: '/js/', method: 'GET', auth: 'required', handler: (req, res) => {
      if (!/^\/js\/[\w-]+\.js$/.test(req.url)) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end(readFileSync(new URL('../../../packages/web/app' + req.url, import.meta.url)))
    } })
    await http.listen()
    const first = await signIn('First caller')
    const second = await signIn('Second caller')
    assert(a.page.session !== b.page.session && first.id !== second.id && first.cookie !== second.cookie)
    await a.login(http.baseUrl, first)
    await b.login(http.baseUrl, second)
    assert.equal(await b.post('/api/nyx/realtime', { address, model: 'test', voice: 'tone' }), 200)
    await connect(a, 'Alpha')
    await connect(b, 'Bravo')
    assert.equal(negotiations, 2)
    await a.share()
    await a.until('only A shares an approved JPEG', `framesReceived === 1 && screenStream.active && (${ready}) && !document.body.innerText.includes('Bravo')`)
    await b.until('no caption or image from A', `framesReceived === 0 && screenStream.active && (${ready}) && !document.body.innerText.includes('Alpha')`)

    // Delay only navigation, so an unload cannot mask failure to stop the revoked call.
    const holdRedirect = event => { if (new URL(event.url).pathname === '/sign-in') event.preventDefault() }
    a.page.on('will-navigate', holdRedirect)
    const removing = performance.now()
    assert.equal(await b.post('/api/auth/devices/remove', { id: first.id }), 200)
    await a.until('removal by B ends both captures and the channel while online', `navigator.onLine && (${stopped})`, 8000)
    console.log('Revocation observed after', Math.round(performance.now() - removing), 'ms')
    assert.equal(await a.post('/api/voice/access', { start: true }), 401)
    assert.equal(await b.post('/api/voice/access', { start: true }), 200)
    const before = await b.run('window.bytes()')
    await b.share()
    await b.until('keeps sharing across the next renewal', `framesReceived >= 2 && screenStream.active && (${ready})`)
    const after = await b.run('window.bytes()')
    assert(after.length === 2 && after.every((bytes, i) => bytes > before[i]), 'B audio did not advance in both directions')
    assert.equal(negotiations, 2)
    console.log('ok  A returned 401 and B returned 200. Both RTP byte counters on B advanced without renegotiation.')
    console.log('B inbound audio bytes during sharing after revocation', { before, after })
    await a.until('no additional JPEG after the next sharing interval', `framesReceived === 1 && (${stopped})`)
    console.log('JPEGs received after one interval, including A’s initial frame', { a: await a.run('framesReceived'), b: await b.run('framesReceived') })
    a.page.off('will-navigate', holdRedirect)
    await a.win.loadURL(http.baseUrl)
    await a.until('must sign in again', `location.pathname === '/sign-in' && !window.input && !window.screenStream`)

    await a.login(http.baseUrl, await signIn('First caller reconnected'))
    assert.equal(negotiations, 2)
    await connect(a, 'Charlie')
    await a.share()
    await a.until('explicit fresh call can share again', `framesReceived >= 1 && screenStream.active && (${ready})`)
    await b.until('original call still active and isolated', `document.body.innerText.includes('Bravo') && !document.body.innerText.includes('Charlie') && screenStream.active && (${ready})`)
    assert.equal(negotiations, 3)
    assert.equal(await b.post('/api/nyx/realtime', { address: '' }), 200)
    await Promise.all([a, b].map(client => client.until('service withdrawal ends the call', stopped, 8000)))
    status = 0
  } catch (error) {
    console.error(error.message)
  } finally {
    a.win.destroy()
    b.win.destroy()
    provider.closeAllConnections()
    provider.close()
    await http.close()
    await kernel.shutdown()
    rmSync(folder, { recursive: true, force: true })
    app.exit(status)
  }
}).catch(error => { console.error(error.message); app.exit(1) })
