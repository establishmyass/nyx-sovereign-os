import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { openDesk } from '../src/computer/desk.js'
import { isQuiet, leavesApp, readKeys } from '../src/computer/keys.js'
import { readPng } from '../src/computer/picture.js'
import { StandinDriver } from './support/standin-driver.js'

/** @type {StandinDriver} */
let driver
/** @type {ReturnType<typeof openDesk>} */
let desk
/** What the server heard. @type {any[]} */
let told
/** What the owner saw. @type {any[]} */
let shown
let clock = 0
const never = new AbortController().signal
const pause = ms => new Promise(done => setTimeout(done, ms))

beforeEach(() => {
  driver = new StandinDriver()
  ;[told, shown, clock] = [[], [], 1_000_000]
  desk = openDesk({ driver, tell: event => told.push(event), show: state => shown.push(state), platform: 'linux', now: () => clock += 1 })
})

const ask = async (question, signal = never) => (await desk.answer(question, signal)).ok
const open = (more = {}) => ask({ do: 'open', session: 's', apps: ['Notes', 'Mail'], forMs: 60_000, ...more })
const look = async (more = {}) => (await ask({ do: 'look', session: 's', picture: false, whole: false, ...more })).screen
/** A step on the screen that she sees now. Time runs faster, so that nobody waits for what doesn't come. */
const step = async (act, state) => { const on = state ?? (await look()).state; const end = setInterval(() => { clock += 500 }, 5); try { return await ask({ do: 'act', session: 's', state: on, act }) } finally { clearInterval(end) } }
const press = thing => ({ do: 'press', at: { thing }, button: 'left', times: 1 })
const over = /This session on the computer is over/
const theirs = /The owner has mouse and keyboard/

test('sees and does nothing without a session, and nothing of another one', async () => {
  await assert.rejects(look(), over)
  await assert.rejects(ask({ do: 'act', session: 's', state: 'x', act: press('b1') }), over)
  await open()
  await assert.rejects(look({ session: 'another' }), over)
  assert.deepEqual(await ask({ do: 'close', session: 'another' }), {})
  assert.equal(desk.hands, 'her')
  await ask({ do: 'close', session: 's' })
  await assert.rejects(look(), over)
  // The server closed it, so it needs no news of that.
  assert.deepEqual([desk.hands, told, driver.listeners, shown.at(-1)], ['none', [], 0, undefined])
})

test('gives the screen as things with short names, and does a step on them', async () => {
  await open()
  const screen = await look()
  assert.deepEqual([screen.app, screen.title, screen.things], ['Notes', 'Shopping', [{ id: 'b1', kind: 'button', name: 'Bold' }, { id: 't2', kind: 'text field', name: 'Title', value: '' }]])
  assert.deepEqual(await step(press('b1'), screen.state), { result: 'done' })
  assert.deepEqual(driver.did[0], { do: 'press', thing: driver.things[0], point: { x: 120, y: 110 }, button: 'left', times: 1 })
  assert.deepEqual(shown.find(state => state?.doing !== '' && state !== undefined), { apps: ['Notes', 'Mail'], until: shown[0].until, isWithOwner: false, doing: 'Pressing "Bold"', at: { x: 100, y: 100, width: 40, height: 20 } })
  // Long words go out in pieces, and arrive whole.
  const text = 'Milk, bread and äpples 🍎 for the whole of the coming week'
  assert.deepEqual(await step({ do: 'type', at: { thing: 't2' }, text }), { result: 'done' })
  assert.deepEqual([driver.things[1].value, driver.did.slice(1).map(did => did.do)], [text, ['focus', 'type', 'type']])
  assert.equal(shown.some(state => JSON.stringify(state)?.includes('Milk')), false)
  assert.deepEqual(await step({ do: 'keys', keys: 'Control+S' }), { result: 'done' })
  assert.deepEqual(driver.did.at(-1), { do: 'keys', held: ['Control'], key: 'S' })
  assert.deepEqual(await step({ do: 'open', app: 'Mail' }), { result: 'done' })
})

test('says what really came of a step', async () => {
  await open()
  driver.effect = () => undefined
  assert.deepEqual(await step(press('b1')), { result: 'nothing' })
  assert.deepEqual(await step({ do: 'scroll', by: 1 }), { result: 'unclear' })
  assert.deepEqual(await step({ do: 'open', app: 'Mail' }), { result: 'nothing', note: 'Mail didn\'t come to the front.' })
  driver.before = async () => { throw new Error('This button is switched off.') }
  assert.deepEqual(await step(press('b1')), { result: 'refused', note: 'This button is switched off.' })
})

test('does a step only on the screen that she saw last', async () => {
  await open()
  const { state } = await look()
  driver.things[0].name = 'Delete'
  assert.deepEqual(await step(press('b1'), state), { result: 'refused', note: 'The screen has changed. Look again.' })
  driver.things[0].name = 'Bold'
  // The same screen again, but she had her one step on it.
  assert.equal((await step(press('b1'), state)).result, 'refused')
  assert.equal((await step(press('b9'))).note, 'There is no "b9" on the screen any more. Look again.')
  assert.deepEqual(driver.did, [])
  // A clock that goes on changes nothing.
  driver.title = 'Shopping 12:41'
  const before = await look()
  driver.title = 'Shopping 12:42'
  assert.equal((await step(press('b1'), before.state)).result, 'done')
})

test('leaves every app alone that the owner didn\'t allow', async () => {
  await open()
  const { state } = await look()
  assert.equal((await step({ do: 'open', app: 'Bank' }, state)).note, 'The owner didn\'t allow Bank.')
  driver.frontApp = 'Bank'
  driver.title = 'Account 4711'
  const bank = await ask({ do: 'look', session: 's', picture: true, whole: false })
  assert.deepEqual([bank.screen.app, bank.screen.title, bank.screen.things, bank.picture], ['Bank', '', [], undefined])
  for (const act of [press('b1'), { do: 'keys', keys: 'a' }, { do: 'type', text: 'x' }, { do: 'scroll', by: 1 }]) assert.equal((await step(act)).note, 'Bank is in front, and the owner didn\'t allow it.', act.do)
  assert.deepEqual(driver.did, [])
  // A message of the bank comes up over the button. The button itself can still be told, the place not.
  driver.frontApp = 'Notes'
  driver.windows = [{ app: 'Bank', area: { x: 90, y: 90, width: 60, height: 60 } }, ...driver.windows]
  await step(press('b1'))
  assert.equal(driver.did.at(-1).point, undefined)
  assert.equal((await step({ do: 'drag', at: { thing: 'b1' }, to: { thing: 't2' } })).result, 'refused')
  // It takes the keyboard while she writes.
  driver.did = []
  driver.before = async ({ do: what }) => { if (what === 'type') driver.frontApp = 'Bank' }
  assert.deepEqual(await step({ do: 'type', at: { thing: 't2' }, text: 'x'.repeat(100) }), { result: 'partly', note: 'Another app came to the front. 40 of 100 letters are written.' })
})

test('does nothing at a place where something else lies over what she means', async () => {
  await open()
  // Mail is allowed too, but what it shows there isn't the field that she read.
  driver.windows = [{ app: 'Mail', area: { x: 90, y: 90, width: 250, height: 200 } }, ...driver.windows]
  await step(press('b1'))
  assert.deepEqual(driver.did, [{ do: 'press', thing: driver.things[0], button: 'left', times: 1 }])
  await step({ do: 'type', at: { thing: 't2' }, text: 'x' })
  assert.deepEqual(driver.did[1], { do: 'focus', thing: { key: 'title', kind: 'text field', name: 'Title', value: '', area: { x: 100, y: 200, width: 200, height: 20 } } })
  assert.match((await step({ do: 'scroll', at: { thing: 't2' }, by: 1 })).note, /Something else lies over it/)
  driver.windows = driver.windows.slice(1)
  await step({ do: 'type', at: { thing: 't2' }, text: 'y' })
  assert.deepEqual(driver.did.at(-2).point, { x: 200, y: 210 })
  assert.equal((await step({ do: 'scroll', at: { thing: 't2' }, by: 1 })).result, 'done')
})

test('never gets out of the allowed apps by keys that belong to the system', async () => {
  await open()
  for (const keys of ['Meta', 'Super+R', 'Alt+Tab', 'Alt+F2', 'Control+Alt+T', 'Control+Shift+Escape', 'Tab Super+L']) assert.equal((await step({ do: 'keys', keys })).result, 'refused', keys)
  assert.deepEqual(driver.did, [])
  const leaves = (keys, platform) => readKeys(keys).some(key => leavesApp(key, platform))
  assert.deepEqual(['Command+Space', 'Command+Tab', 'Command+Q', 'Control+ArrowUp', 'Command+Option+Escape', 'Command+S', 'Command+C', 'Option+ArrowLeft'].map(keys => leaves(keys, 'darwin')), [true, true, true, true, true, false, false, false])
  assert.deepEqual(['Win+R', 'Ctrl+Esc', 'Control+S', 'Shift+Tab', 'F5'].map(keys => leaves(keys, 'win32')), [true, true, false, false, false])
})

test('reads keys as people write them', () => {
  assert.deepEqual(readKeys('ctrl + shift + Page Down'), [{ held: ['Control', 'Shift'], key: 'PageDown' }])
  assert.deepEqual(readKeys('Tab Enter y'), [{ held: [], key: 'Tab' }, { held: [], key: 'Enter' }, { held: [], key: 'y' }])
  assert.deepEqual([readKeys('Control++'), readKeys('+'), readKeys('Esc')], [[{ held: ['Control'], key: '+' }], [{ held: [], key: '+' }], [{ held: [], key: 'Escape' }]])
  for (const wrong of ['Hyper+X', 'Control+Foo', '']) assert.throws(() => readKeys(wrong), /There is no key/, wrong)
  assert.deepEqual(['Tab', 'Shift+Home', 'Control+ArrowLeft', 'a', 'Control+V', 'Enter', 'Alt+ArrowLeft'].map(keys => isQuiet(readKeys(keys)[0])), [true, true, true, false, false, false, false])
})

test('never reads or fills a field for a password', async () => {
  driver.things.push({ key: 'password', kind: 'text field', name: 'Password', value: 'hunter2', takesSecret: true, area: { x: 100, y: 250, width: 200, height: 20 } })
  await open()
  const screen = await look()
  assert.deepEqual(screen.things[2], { id: 't3', kind: 'text field', name: 'Password', takesSecret: true })
  assert.equal((await step({ do: 'type', at: { thing: 't3' }, text: 'x' })).result, 'refused')
  assert.equal((await step({ do: 'type', at: { thing: 't2' }, text: 'ada\thunter2' })).result, 'refused')
  driver.things[2].hasKeyboard = true
  for (const act of [{ do: 'type', text: 'x' }, { do: 'keys', keys: 'h' }, { do: 'keys', keys: 'Control+V' }, { do: 'keys', keys: 'Enter' }]) assert.deepEqual(await step(act), { result: 'refused', note: 'A password or a code belongs there, and only the owner writes it.' }, JSON.stringify(act))
  // Also when she names the place in a picture.
  const { screen: seen } = await ask({ do: 'look', session: 's', picture: true, whole: true })
  assert.equal((await step({ do: 'type', at: { x: 60, y: 205 }, text: 'x' }, seen.state)).result, 'refused')
  assert.deepEqual(driver.did, [])
  assert.equal((await step({ do: 'keys', keys: 'Tab' })).result, 'done')
})

test('shows no field for a password in a picture, and writes nothing into a terminal that asks for one', async () => {
  // Its letters can be seen, because somebody pressed the eye beside it.
  driver.things.push({ key: 'password', kind: 'text field', name: 'Password', takesSecret: true, area: { x: 100, y: 250, width: 200, height: 20 } })
  driver.spots.push({ area: { x: 110, y: 255, width: 50, height: 10 }, color: [1, 200, 3] })
  await open()
  const { ok: { screen }, picture } = await desk.answer({ id: 1, do: 'look', session: 's', picture: true, whole: true }, never)
  const { width, pixels } = readPng(picture)
  const at = (x, y) => [...pixels.subarray(((y - 50) * width + x - 50) * 4, ((y - 50) * width + x - 50) * 4 + 3)]
  assert.deepEqual([at(120, 260), at(299, 269), at(301, 260), at(70, 70)], [[0, 0, 0], [0, 0, 0], [250, 250, 250], [200, 40, 40]])
  // A press on it still only gives it the keyboard.
  assert.equal((await step({ do: 'press', at: { x: 60, y: 210 }, button: 'left', times: 1 }, screen.state)).result, 'done')

  // The driver can't always say it of the keyboard alone. What it said of the screen counts as well.
  driver.things = [{ key: 'terminal', kind: 'terminal', name: 'Terminal', takesSecret: true, hasKeyboard: true }]
  driver.front = async () => ({ app: 'Notes', takesSecret: false })
  driver.did = []
  for (const act of [{ do: 'type', text: 'x' }, { do: 'keys', keys: 'x' }, { do: 'keys', keys: 'Enter' }]) assert.equal((await step(act)).result, 'refused', JSON.stringify(act))
  assert.deepEqual(driver.did, [])
  assert.equal((await step({ do: 'keys', keys: 'Tab x' })).result, 'done')
})

test('gives mouse and keyboard to the owner the moment they use them', async () => {
  await open()
  /** @type {any} */
  let wasAborted
  driver.before = (_step, signal) => new Promise((done) => { signal.addEventListener('abort', () => { wasAborted = true; done(undefined) }) })
  const { state } = await look()
  const pressing = ask({ do: 'act', session: 's', state, act: press('b1') })
  await pause(5)
  driver.ears?.hand({ kind: 'press' })
  await assert.rejects(pressing, theirs)
  assert.deepEqual([wasAborted, driver.did, driver.letGos, told], [true, [], 1, [{ event: 'hands', session: 's', to: 'owner' }]])
  assert.equal(shown.at(-1).isWithOwner, true)
  await assert.rejects(look(), theirs)
  await assert.rejects(ask({ do: 'act', session: 's', state, act: press('b1') }), theirs)
  // Only the owner gives it back, and what she saw before counts for nothing.
  driver.before = async () => undefined
  await ask({ do: 'give', session: 's', to: 'her' })
  assert.equal((await step(press('b1'), state)).result, 'refused')
  assert.equal((await step(press('b1'))).result, 'done')
  driver.ears?.hand({ kind: 'key', isEscape: false })
  desk.giveBack()
  assert.deepEqual(told.slice(1), [{ event: 'hands', session: 's', to: 'owner' }, { event: 'hands', session: 's', to: 'her' }])
})

test('doesn\'t wait for a driver that hangs', async () => {
  await open()
  driver.before = () => new Promise(() => undefined)
  const { state } = await look()
  const pressing = ask({ do: 'act', session: 's', state, act: press('b1') })
  await pause(5)
  driver.ears?.hand({ kind: 'press' })
  await assert.rejects(pressing, theirs)
  await ask({ do: 'give', session: 's', to: 'her' })
  assert.equal((await look()).app, 'Notes')
})

test('takes a mouse for moved only when it went somewhere, and not right after it was given back', async () => {
  await open()
  clock += 2000
  driver.ears?.hand({ kind: 'move', by: 2 })
  clock += 600
  driver.ears?.hand({ kind: 'move', by: 2 })
  assert.equal(desk.hands, 'her')
  for (let i = 0; i < 3; i += 1) driver.ears?.hand({ kind: 'move', by: 2 })
  assert.equal(desk.hands, 'owner')
  await ask({ do: 'give', session: 's', to: 'her' })
  driver.ears?.hand({ kind: 'move', by: 300 })
  assert.equal(desk.hands, 'her')
  // A press counts at once.
  driver.ears?.hand({ kind: 'press' })
  assert.equal(desk.hands, 'owner')
})

test('ends everything after Escape twice within 600 ms, and only then', async () => {
  const escape = () => driver.ears?.hand({ kind: 'key', isEscape: true })
  await open()
  escape()
  assert.equal(desk.hands, 'owner')
  clock += 700
  escape()
  assert.equal(desk.hands, 'owner')
  driver.ears?.hand({ kind: 'key', isEscape: false })
  escape()
  assert.equal(desk.hands, 'owner')
  clock += 590
  escape()
  assert.deepEqual([desk.hands, told.at(-1), driver.listeners], ['none', { event: 'over', session: 's', why: 'stopped' }, 0])
  await assert.rejects(ask({ do: 'give', session: 's', to: 'her' }), over)
})

test('ends when the time is over, when the line is lost, and when nobody hears the owner any more', async () => {
  await open({ forMs: 30 })
  await pause(60)
  assert.deepEqual([desk.hands, told], ['none', [{ event: 'over', session: 's', why: 'ended' }]])
  // The computer slept, and its clock is ahead of the timer.
  await open({ forMs: 60_000 })
  clock += 60_000
  await assert.rejects(look(), over)
  await open()
  desk.end()
  await assert.rejects(look(), over)
  await open()
  driver.ears?.deaf('gone')
  await assert.rejects(look(), over)
  // Never longer than an hour, whatever the server says.
  await open({ forMs: 1e12 })
  assert.ok(shown.at(-1).until - clock <= 3_600_000)
  assert.equal(driver.listeners, 1)
})

test('doesn\'t begin when something is missing, when it can\'t hear the owner, or when it was stopped meanwhile', async () => {
  driver.lacks = 'Allow Nyx under Privacy, Accessibility.'
  await assert.rejects(open(), /Allow Nyx under Privacy/)
  driver.lacks = ''
  const { listen } = driver
  driver.listen = async () => { throw new Error('Nobody hears the mouse here.') }
  await assert.rejects(open(), /Nobody hears the mouse/)
  /** @type {any} */
  let goOn
  driver.listen = async (ears) => { await new Promise((done) => { goOn = done }); return listen(ears) }
  const opens = open()
  await pause(2)
  desk.end()
  goOn()
  await assert.rejects(opens, /stopped before it was open/)
  const taken = new AbortController()
  const late = desk.answer({ do: 'open', session: 's', apps: ['Notes'], forMs: 1000, id: 1 }, taken.signal)
  await pause(2)
  taken.abort(new Error('It was taken back.'))
  await assert.rejects(late, /taken back/)
  goOn()
  await pause(2)
  assert.deepEqual([desk.hands, driver.listeners, driver.did], ['none', 0, []])
})

test('shows a picture of the allowed windows, then only what changed, and takes points in that', async () => {
  await open()
  const shot = async (whole = false) => { const { ok, picture } = await desk.answer({ id: 1, do: 'look', session: 's', picture: true, whole }, never); return { ...ok, png: picture === undefined ? undefined : readPng(picture) } }
  const first = await shot()
  assert.deepEqual([first.picture, first.png?.width, first.png?.height], [{ mimeType: 'image/png' }, 400, 300])
  const same = await shot()
  assert.deepEqual([same.isPictureSame, same.picture, same.png], [true, undefined, undefined])
  driver.spots.push({ area: { x: 300, y: 200, width: 10, height: 10 }, color: [0, 160, 0] })
  const next = await shot()
  assert.deepEqual([next.picture, next.png?.width, next.png?.height], [{ mimeType: 'image/png', isPart: true }, 58, 58])
  // The green square lies 24 in from the corner of this part. On the screen that is 300,200.
  assert.equal((await step({ do: 'press', at: { x: 25, y: 26 }, button: 'left', times: 1 }, next.screen.state)).result, 'done')
  assert.deepEqual(driver.did.at(-1).point, { x: 301, y: 202 })
  assert.equal((await shot(true)).png?.width, 400)
  assert.equal((await step({ do: 'press', at: { x: 400, y: 5 }, button: 'left', times: 1 }, (await shot(true)).screen.state)).note, 'This point lies outside of the last picture.')
})

test('presses a point only in a picture of this very screen, and only while it looks the same there', async () => {
  await open()
  const point = { do: 'press', at: { x: 250, y: 150 }, button: 'left', times: 1 }
  assert.match((await step(point)).note, /Look with a picture first/)
  const shot = async () => (await ask({ do: 'look', session: 's', picture: true, whole: true })).screen.state
  const before = await shot()
  // Nothing of it stands in the text of the screen.
  driver.spots.push({ area: { x: 290, y: 190, width: 40, height: 40 }, color: [9, 9, 9] })
  assert.match((await step(point, before)).note, /looks different there now/)
  const now = await shot()
  // A line that blinks in a field is no difference.
  driver.spots.push({ area: { x: 300, y: 190, width: 1, height: 20 }, color: [255, 255, 255] })
  assert.equal((await step(point, now)).result, 'done')
  assert.equal(driver.did.length, 1)
})

test('gives no picture in which something came up at the last moment', async () => {
  await open()
  let count = 0
  driver.meanwhile = () => { count += 1; driver.windows = [{ app: 'Bank', area: { x: count, y: 60, width: 100, height: 100 } }, ...driver.windows.slice(-2)] }
  await assert.rejects(look({ picture: true }), /Too much moves on the screen/)
  assert.equal(count, 3)
  driver.meanwhile = () => undefined
  const { picture } = await desk.answer({ id: 1, do: 'look', session: 's', picture: true, whole: false }, never)
  const png = readPng(picture)
  assert.deepEqual([...png.pixels.subarray((20 * png.width + 20) * 4, (20 * png.width + 20) * 4 + 3)], [0, 0, 0])
})
