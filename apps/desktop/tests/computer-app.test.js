import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { beforeEach, test } from 'node:test'

// Electron and the driver of this system are stand-ins here, so nothing touches the desktop that the test runs on.
const electron = new URL('support/standin-electron.mjs', import.meta.url).href
const driver = new URL('support/standin-open-driver.mjs', import.meta.url).href
registerHooks({ resolve: (name, context, next) => name === 'electron' ? { url: electron, shortCircuit: true } : name === './driver.js' && context.parentURL?.endsWith('/computer/app.js') ? { url: driver, shortCircuit: true } : next(name, context) })
const { openComputer } = await import('../src/computer/app.js')
const { system } = await import(electron)
/** The local test keyring reverses each input. @param {string} server */
function boundKey(server, id = 'computer-1') {
  const record = JSON.stringify({ version: 1, server, id, key: 'right' })
  return `sealed:${Buffer.from([...record].reverse().join('')).toString('base64')}`
}
beforeEach(() => { Object.assign(system, { available: true, isLocked: false, backend: 'gnome_libsecret', answer: 1 }) })

/** @param {object} computer */
function settingsWith(computer, server = '') {
  let state = { server, computer }
  return { get: () => state, set: (/** @type {object} */ patch) => { state = { ...state, ...patch } } }
}
const until = async (/** @type {() => unknown} */ isIt) => { for (let i = 0; i < 200 && !await isIt(); i += 1) await new Promise((done) => { setTimeout(done, 10) }) }

/** A server that knows only one key. @param {import('node:test').TestContext} t */
async function serve(t, onPair = () => {}) {
  /** @type {(string | undefined)[]} */
  const keys = []
  let pairs = 0
  const server = createServer((req, res) => {
    if (req.url === '/nyx/mesh/pair') { pairs += 1; onPair(); res.end(JSON.stringify({ nodeId: 'computer-1', meshSecret: 'right' })); return }
    keys.push(req.headers.authorization)
    const isRight = req.headers.authorization === 'Bearer right'
    res.writeHead(isRight ? 426 : 401).end(JSON.stringify({ error: isRight ? 'upgrade_required' : 'unauthorized' }))
  })
  await new Promise((done) => { server.listen(0, '127.0.0.1', () => { done(undefined) }) })
  t.after(() => { server.closeAllConnections(); server.close() })
  return { url: `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`, keys, get pairs() { return pairs } }
}

test('keeps the six digits unused while the keyring is unavailable or cannot decrypt', async (t) => {
  const server = await serve(t)
  const settings = settingsWith({ id: '', key: '' }, server.url)
  const computer = await openComputer(/** @type {any} */ ({ settings, window: () => undefined, changed: () => undefined }))
  t.after(() => computer.close())
  system.answer = 0
  system.available = false
  assert.match((await computer.state()).missing, /system keyring/)
  await assert.rejects(computer.connect('123456'), /system keyring/)
  system.available = true
  system.isLocked = true
  await assert.rejects(computer.connect('123456'), /system keyring/)
  system.isLocked = false
  if (process.platform === 'linux') {
    for (const backend of ['basic_text', 'unknown', 'not-yet-known']) {
      system.backend = backend
      await assert.rejects(computer.connect('123456'), /system keyring/)
    }
  }
  assert.equal(server.pairs, 0)
  assert.deepEqual(settings.get().computer, { id: '', key: '' })
  system.backend = 'kwallet6'
  await computer.connect('123456')
  assert.equal(server.pairs, 1)
  assert.match(settings.get().computer.key, /^sealed:/)
})

for (const legacy of ['plain:right', 'right']) {
  test(`migrates an old ${legacy.includes(':') ? 'plain:' : 'unprefixed'} record before it can reconnect`, async (t) => {
    const { url, keys } = await serve(t)
    const settings = settingsWith({ id: 'computer-1', key: legacy }, url)
    system.available = false
    const computer = await openComputer(/** @type {any} */ ({ settings, window: () => undefined, changed: () => undefined, tryAgainMs: 20 }))
    t.after(() => computer.close())
    assert.match((await computer.state()).missing, /saved without encryption/)
    assert.equal(settings.get().computer.key, legacy)
    assert.deepEqual(keys, [])
    const set = settings.set
    settings.set = () => { throw new Error('The disk is full.') }
    system.available = true
    await until(async () => (await computer.state()).missing.includes('could not save'))
    assert.match((await computer.state()).missing, /could not save/)
    assert.equal(settings.get().computer.key, legacy)
    assert.deepEqual(keys, [])
    settings.set = set
    await until(() => keys.length > 0)
    assert.equal(keys[0], 'Bearer right')
    assert.equal(settings.get().computer.key, boundKey(url))
  })
}

test('keeps the previous pairing if the keyring locks while the server answers', async (t) => {
  const server = await serve(t, () => { system.isLocked = true })
  const old = { id: 'old-computer', key: `sealed:${Buffer.from('thgir').toString('base64')}` }
  const settings = settingsWith(old, server.url)
  const computer = await openComputer(/** @type {any} */ ({ settings, window: () => undefined, changed: () => undefined }))
  t.after(() => computer.close())
  system.answer = 0
  await assert.rejects(computer.connect('123456'), /could not keep the new key/)
  assert.equal(server.pairs, 1)
  assert.deepEqual(settings.get().computer, { id: old.id, key: boundKey(server.url, old.id) })
})

test('a protected pairing cannot be moved to a new server, port or computer ID', async t => {
  const { url, keys } = await serve(t)
  for (const key of [boundKey('https://elsewhere.example'), boundKey('http://127.0.0.1:1'), boundKey(url, 'other')]) {
    const settings = settingsWith({ id: 'computer-1', key }, url)
    const computer = await openComputer(/** @type {any} */ ({ settings, window: () => undefined, changed: () => undefined }))
    t.after(() => computer.close())
    assert.match((await computer.state()).missing, /different server or computer/)
    assert.equal(settings.get().computer.key, key)
    assert.deepEqual(keys, [])
  }
})

test('never sends a pairing key to a different server if the owner switches servers', async t => {
  const settings = settingsWith({ id: '', key: '' })
  const server = await serve(t, () => settings.set({ server: 'https://other.example' }))
  settings.set({ server: server.url })
  const computer = await openComputer(/** @type {any} */ ({ settings, window: () => undefined, changed: () => undefined }))
  t.after(() => computer.close())
  system.answer = 0
  await assert.rejects(computer.connect('123456'), /server changed/)
  assert.deepEqual(settings.get().computer, { id: '', key: '' })
  assert.equal((await computer.state()).isOn, false)
})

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
  assert.deepEqual(settings.get().computer, { id: 'computer-1', key: boundKey(url) })
  assert.equal(await computer.disconnect(), 'computer-1')
  assert.equal(settings.get().computer.id, '')
})
