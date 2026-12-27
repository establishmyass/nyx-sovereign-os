import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

// Electron and the driver of this system are stand-ins here, so nothing touches the desktop that the test runs on.
const electron = new URL('support/standin-electron.mjs', import.meta.url).href
const driver = new URL('support/standin-open-driver.mjs', import.meta.url).href
registerHooks({ resolve: (name, context, next) => name === 'electron' ? { url: electron, shortCircuit: true } : name === './driver.js' && context.parentURL?.endsWith('/computer/app.js') ? { url: driver, shortCircuit: true } : next(name, context) })
const { openComputer } = await import('../src/computer/app.js')
const { system } = await import(electron)

/** @param {object} computer */
function settingsWith(computer, server = '') {
  let state = { server, computer }
  return { get: () => state, set: (/** @type {object} */ patch) => { state = { ...state, ...patch } } }
}
const until = async (/** @type {() => unknown} */ isIt) => { for (let i = 0; i < 200 && !await isIt(); i += 1) await new Promise((done) => { setTimeout(done, 10) }) }

/** A server that knows only one key. @param {import('node:test').TestContext} t */
async function serve(t) {
  /** @type {(string | undefined)[]} */
  const keys = []
  const server = createServer((req, res) => {
    if (req.url === '/nyx/mesh/pair') { res.end(JSON.stringify({ nodeId: 'computer-1', meshSecret: 'right' })); return }
    keys.push(req.headers.authorization)
    const isRight = req.headers.authorization === 'Bearer right'
    res.writeHead(isRight ? 426 : 401).end(JSON.stringify({ error: isRight ? 'upgrade_required' : 'unauthorized' }))
  })
  await new Promise((done) => { server.listen(0, '127.0.0.1', () => { done(undefined) }) })
  t.after(() => { server.closeAllConnections(); server.close() })
  return { url: `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`, keys }
}

test('waits for a key that the system keeps locked, and never forgets the computer for that', async (t) => {
  const { url, keys } = await serve(t)
  const settings = settingsWith({ id: 'computer-1', key: `sealed:${Buffer.from('thgir').toString('base64')}` }, url)
  system.isLocked = true
  const computer = await openComputer(/** @type {any} */ ({ settings, window: () => undefined, changed: () => undefined, tryAgainMs: 20 }))
  t.after(() => computer.close())
  await new Promise((done) => { setTimeout(done, 100) })
  assert.deepEqual([keys, settings.get().computer.id], [[], 'computer-1'])
  assert.match((await computer.state()).missing, /keeps the key of this computer locked/)
  system.isLocked = false
  await until(() => keys.length > 0)
  assert.equal(keys[0], 'Bearer right')
  assert.deepEqual([settings.get().computer.id, (await computer.state()).missing], ['computer-1', ''])
})

test('forgets the computer when the server doesn\'t know it any more', async (t) => {
  const { url } = await serve(t)
  const settings = settingsWith({ id: 'computer-1', key: 'plain:old' }, url)
  const computer = await openComputer(/** @type {any} */ ({ settings, window: () => undefined, changed: () => undefined }))
  t.after(() => computer.close())
  await until(() => settings.get().computer.id === '')
  assert.deepEqual([settings.get().computer, (await computer.state()).isOn], [{ id: '', key: '' }, false])
})

test('connects only after the owner said yes in a window of the app, and keeps the key sealed', async (t) => {
  const { url } = await serve(t)
  const settings = settingsWith({ id: '', key: '' }, url)
  const computer = await openComputer(/** @type {any} */ ({ settings, window: () => undefined, changed: () => undefined }))
  t.after(() => computer.close())
  system.answer = 1
  await assert.rejects(computer.connect('123456'), /You said no/)
  assert.equal(settings.get().computer.id, '')
  system.answer = 0
  await computer.connect('123 456')
  assert.deepEqual(settings.get().computer, { id: 'computer-1', key: `sealed:${Buffer.from('thgir').toString('base64')}` })
  assert.equal(await computer.disconnect(), 'computer-1')
  assert.equal(settings.get().computer.id, '')
})
