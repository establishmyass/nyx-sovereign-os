import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openDesk } from '../src/computer/desk.js'
import { openDriver } from '../src/computer/mac.js'
import { writePng } from '../src/computer/picture.js'

const here = path => fileURLToPath(new URL(path, import.meta.url))
const never = new AbortController().signal
let folder = ''
/** @type {import('../src/computer/driver.js').Driver[]} */
let open = []
/** The programs of macOS that it started, with what they got. @type {any[]} */
let ran = []

beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-mac-')); ran = [] })
afterEach(async () => { for (const driver of open) await driver.close(); open = []; rmSync(folder, { recursive: true, force: true }) })

/** The real scripts, on a Mac that exists only here. */
function mac(world = {}) {
  const env = { NYX_FAKE_LOG: join(folder, 'log'), NYX_FAKE_WORLD: JSON.stringify(world) }
  const script = (file, ...more) => ({ program: process.execPath, args: [here('support/fake-mac.mjs'), here(`../src/computer/mac/${file}`), ...more], env })
  const driver = openDriver({ hands: script('hands.js', String(process.pid)), ears: script('ears.js'), run: async (program, args) => {
    ran.push([program, ...args])
    if (program.endsWith('screencapture')) writeFileSync(args.at(-1), writePng({ width: 2000, height: 1600, pixels: Buffer.alloc(2000 * 1600 * 4, 255) }))
  } })
  open.push(driver)
  return driver
}
const log = () => existsSync(join(folder, 'log')) ? readFileSync(join(folder, 'log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []

test('Mac: says what the owner has to allow, and lets macOS ask only once', async () => {
  const driver = mac({ isTrusted: false, isHeard: false })
  const words = await driver.missing()
  assert.match(words, /Accessibility, and switch Nyx on\. .*Input Monitoring, and switch Nyx on\./)
  assert.equal(await driver.missing(), words)
  assert.deepEqual(log(), ['asked for accessibility', 'asked for listening'])
  assert.match(await mac({ isHeard: false }).missing(), /^Nyx can't notice your own mouse and keyboard yet/)
  assert.equal(await mac().missing(), '')
})

test('Mac: reads what stands in the window in front, and nothing that is hidden or secret', async () => {
  const { app, title, things, windows } = await mac().look(['Notes'], never)
  assert.deepEqual([app, title], ['Notes', 'Shopping'])
  assert.deepEqual(things.map(({ kind, name, value, takesSecret }) => [kind, name, value, takesSecret]), [
    ['menu', 'File', undefined, undefined], ['button', 'Bold', undefined, undefined], ['button', 'Send', undefined, undefined], ['text', 'Title', undefined, undefined],
    ['text field', 'Title', 'Milk', undefined], ['text field', 'Key', undefined, true], ['text field', 'Verification code', undefined, true],
  ])
  assert.deepEqual(things[1].area, { x: 60, y: 80, width: 100, height: 18 })
  // The arrow, the see-through window over the desktop and the empty part of the Dock hide nothing.
  assert.deepEqual(windows, [
    { app: 'Nyx', area: { x: 0, y: 0, width: 1000, height: 800 }, isOverlay: true }, { app: 'Dock', area: { x: 200, y: 740, width: 600, height: 60 } },
    { app: 'Notes', area: { x: 50, y: 50, width: 400, height: 500 } }, { app: 'Bank', area: { x: 0, y: 0, width: 900, height: 700 } },
  ])
  assert.equal((await mac({ titles: false }).look(['Notes'], never)).windows?.[0].isOverlay, true)
  // Of another app only the name.
  const bank = await mac({ frontPid: 200 }).look(['Notes'], never)
  assert.deepEqual([bank.app, bank.title, bank.things], ['Bank', '', []])
  await assert.rejects(mac({ isSilent: true }).look(['Notes'], never), /The app in front doesn't answer/)
})

test('Mac: presses, writes and scrolls, with keys that fit the keyboard of the owner', async () => {
  const driver = mac()
  const all = (await driver.look(['Notes'], never)).things
  const thing = name => all.find(item => item.name === name && item.kind !== 'text')
  await driver.act({ do: 'press', thing: thing('Bold'), point: { x: 110, y: 89 }, button: 'left', times: 1 }, never)
  await assert.rejects(driver.act({ do: 'press', thing: thing('Send'), point: { x: 110, y: 109 }, button: 'left', times: 1 }, never), /It is switched off right now/)
  await driver.act({ do: 'press', thing: thing('Title'), point: { x: 110, y: 149 }, button: 'left', times: 2 }, never)
  const at = { x: 110, y: 149 }
  assert.deepEqual(log(), [['AXPress', 'Bold'], ...[1, 2].flatMap(count => [[1, { kind: 'move', at, button: 0, count: 1 }], ...['down', 'up'].map(kind => [1, { kind, at, button: 0, count }])])])
  await driver.act({ do: 'focus', thing: thing('Title') }, never)
  await driver.act({ do: 'type', text: ', 茶 🍎' }, never)
  const after = (await driver.look(['Notes'], never)).things.find(({ hasKeyboard }) => hasKeyboard === true)
  assert.deepEqual([after?.name, after?.value], ['Title', 'Milk, 茶 🍎'])
  assert.deepEqual(await driver.front(never), { app: 'Notes', takesSecret: false })
  const before = log().length
  await driver.act({ do: 'keys', held: ['Meta'], key: 'S' }, never)
  await driver.act({ do: 'keys', held: ['Shift'], key: 'ArrowLeft' }, never)
  await driver.act({ do: 'scroll', by: 0.5 }, never)
  assert.deepEqual(log().slice(before).filter(([, event]) => event.isDown === true).map(([, { key, flags }]) => [key, flags]), [[18, 0x100000], [123, 0xa20000]])
  assert.deepEqual(log().slice(before).filter(([, { kind }]) => kind === 'wheel').map(([, { by, at: place }]) => [by, place]), [[-100, { x: 250, y: 300 }], [-100, { x: 250, y: 300 }], [-13, { x: 250, y: 300 }]])
  await assert.rejects(driver.act({ do: 'keys', held: ['Meta'], key: 'é' }, never), /There is no key "é" on this keyboard/)
})

test('Mac: a menu opens and shows what is in it, but never the one of macOS itself', async () => {
  const driver = mac()
  const [file] = (await driver.look(['Notes'], never)).things
  await driver.act({ do: 'press', thing: file, button: 'left', times: 1 }, never)
  assert.deepEqual((await driver.look(['Notes'], never)).things.slice(0, 2).map(({ kind, name }) => [kind, name]), [['menu', 'File'], ['menu item', 'Save']])
})

test('Mac: nothing is written where a password belongs, or where nobody knows', async () => {
  const driver = mac()
  const { things } = await driver.look(['Notes'], never)
  for (const name of ['Key', 'Verification code']) {
    await driver.act({ do: 'focus', thing: /** @type {any} */ (things.find(item => item.name === name)) }, never)
    assert.equal((await driver.front(never)).takesSecret, true, name)
  }
  assert.equal((await mac({ isSecure: true }).front(never)).takesSecret, true)
  assert.equal((await mac({ isSilent: true }).front(never)).takesSecret, true)
})

test('Mac: opens apps by the name that the Finder shows, and gives a picture only when it may', async () => {
  const driver = mac()
  assert.deepEqual(await driver.apps(), ['Bank', 'Notes', 'Mail'])
  await driver.act({ do: 'open', app: 'Mail' }, never)
  await assert.rejects(driver.act({ do: 'open', app: '-R /etc' }, never), /There is no app "-R \/etc" on this computer/)
  const shot = await driver.shoot?.(never)
  assert.deepEqual(shot?.area, { x: 0, y: 0, width: 1000, height: 800 })
  assert.deepEqual(ran.map(line => line.slice(0, -1)), [['/usr/bin/open', '-a'], ['/usr/sbin/screencapture', '-x', '-t', 'png', '-R0,0,1000,800']])
  assert.equal(ran[0].at(-1), '/Applications/Mail.app')
  assert.equal(existsSync(dirname(ran[1].at(-1))), false)
  await assert.rejects(mac({ isScreenAllowed: false }).shoot?.(never) ?? Promise.resolve(), /Screen Recording/)
  assert.equal(ran.length, 2)
})

test('Mac: hears the owner, one press of a key at a time, and says when it is over', async () => {
  const still = Array.from({ length: 3 }, () => ({}))
  /** @type {any[]} */
  const heard = []
  const driver = mac({ hands: [...still, { 5: 4 }, { 5: 4, 10: 1, escape: true }, { 5: 4, 10: 1, escape: true }, { 5: 4, 10: 1 }, { 5: 4, 10: 2 }, { 5: 4, 10: 2, 22: 1 }, { 5: 4, 10: 2, 22: 1, 12: 1 }] })
  await new Promise((done) => { void driver.listen({ hand: what => heard.push(what), deaf: () => done(undefined) }) })
  assert.deepEqual(heard, [{ kind: 'move', by: 1 }, { kind: 'key', isEscape: true }, { kind: 'key', isEscape: false }, { kind: 'press' }, { kind: 'key', isEscape: false }])
})

test('Mac: a whole session through desk.js, from the first look to the last letter', async () => {
  const driver = mac({ isStaying: true })
  const desk = openDesk({ driver, tell: () => undefined, platform: 'darwin' })
  const ask = async (/** @type {any} */ question) => (await desk.answer({ session: 's', ...question }, never)).ok
  await ask({ do: 'open', apps: ['Notes'], forMs: 60_000 })
  let { screen } = await ask({ do: 'look', picture: true, whole: false })
  const field = screen.things.find(item => item.name === 'Title' && item.kind === 'text field')
  assert.deepEqual(await ask({ do: 'act', state: screen.state, act: { do: 'type', at: { thing: field.id }, text: ' and bread' } }), { result: 'done' })
  ;({ screen } = await ask({ do: 'look', picture: false, whole: false }))
  assert.equal(screen.things.find(({ id }) => id === field.id).value, 'Milk and bread')
  assert.deepEqual(await ask({ do: 'act', state: screen.state, act: { do: 'press', at: { thing: screen.things.find(({ name }) => name === 'Bold').id }, button: 'left', times: 1 } }), { result: 'done' })
  await ask({ do: 'close' })
  assert.equal(desk.hands, 'none')
})
