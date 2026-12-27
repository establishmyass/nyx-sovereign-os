import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { piecesOf } from '../src/computer/helper/pieces.js'
import { helpedDriver } from '../src/computer/helper/driver.js'
import { openDriver as openWindows } from '../src/computer/windows.js'

const never = new AbortController().signal
const standin = fileURLToPath(new URL('support/standin-helper.mjs', import.meta.url))
const helper = (way = 'answers', answers = {}) => ({ program: process.execPath, args: [standin, way, JSON.stringify(answers)] })
const SCREEN = { app: 'Notes', title: 'Übung', things: [{ key: '1', kind: 'text field', name: 'PIN', value: '1234' }, { key: '2', kind: 'text field', name: 'Spinning wheels', value: 'two' }], windows: [{ app: 'Notes', area: { x: 0, y: 0, width: 100, height: 200 } }] }
/** What the hands were asked to do. @type {any[]} */
let asked = []
const driverWith = (hands, ears = helper('ears')) => helpedDriver({
  hands, ears, words: why => `stopped: ${why}`, missing: lacks => lacks.join(' and '),
  shoot: async (ask, signal) => { asked.push(await ask({ do: 'shoot', words: 'schön 🍎' }, signal)); return { area: { x: 0, y: 0, width: 1, height: 1 }, png: Buffer.alloc(0) } },
  open: async (app) => { asked.push(app) },
})

test('a helper: only plain signs go over, and it starts again after it broke', async () => {
  asked = []
  const driver = driverWith(helper())
  await driver.shoot?.(never)
  await driver.shoot?.(never)
  assert.deepEqual(asked, [1, 2].map(count => ({ question: { do: 'shoot', words: 'schön 🍎' }, isPlain: true, count })))
  await driver.close()
  // A new one, because the old one was asked to go.
  await driver.shoot?.(never)
  assert.equal(asked[2].count, 1)
  await driver.close()
  const broken = driverWith(helper('fails', { words: 'No such service.' }))
  await assert.rejects(broken.look([], never), /stopped: No such service\./)
  assert.equal(await broken.missing(), 'stopped: No such service.')
  assert.equal(await driverWith({ program: '/there/is/no/such/program', args: [] }).missing().then(words => /ENOENT/.test(words)), true)
})

test('a helper: what a system lacks, what is secret, and which apps there are', async () => {
  const driver = driverWith(helper('answers', { missing: ['this', 'that'], look: SCREEN, front: { app: 'Notes', focus: { kind: 'text field', name: 'Security code' }, takesSecret: false }, apps: [{ name: 'Notes', path: '/new' }, { name: 'Notes', path: '/old' }] }))
  assert.equal(await driver.missing(), 'this and that')
  const { title, things } = await driver.look([], never)
  assert.deepEqual([title, things], ['Übung', [{ key: '1', kind: 'text field', name: 'PIN', takesSecret: true }, SCREEN.things[1]]])
  assert.deepEqual(await driver.front(never), { app: 'Notes', takesSecret: true })
  // On these systems nothing says that a field is a terminal, only the question at its end.
  const terminal = driverWith(helper('answers', { look: { ...SCREEN, things: ['$ sudo ls\n[sudo] password for ada: ', '$ cat notes\nThe password: it is on paper\n$ '].map((value, i) => ({ key: String(i), kind: 'text field', name: 'shell', value })) } }))
  assert.deepEqual((await terminal.look([], never)).things.map(({ takesSecret, value }) => [takesSecret, value === undefined]), [[true, true], [undefined, false]])
  await terminal.close()
  asked = []
  await driver.act({ do: 'open', app: 'Notes' }, never)
  assert.deepEqual([asked, await driver.apps()], [[{ name: 'Notes', path: '/new' }], ['Notes']])
  await assert.rejects(driver.act({ do: 'open', app: 'Bank' }, never), /There is no app "Bank"/)
  await driver.close()
})

test('a helper: hears the owner, and says when it can\'t any more', async () => {
  /** @type {any[]} */
  const heard = []
  const stop = await driverWith(helper(), helper('ears')).listen({ hand: what => heard.push(what), deaf: () => heard.push('deaf') })
  while (heard.length === 0) await new Promise(done => setTimeout(done, 5))
  stop()
  await new Promise(done => setTimeout(done, 100))
  assert.deepEqual(heard, [{ kind: 'press' }])
  const why = await new Promise((done, fail) => { driverWith(helper(), helper('ears that end')).listen({ hand: () => undefined, deaf: done }).catch(fail) })
  assert.match(why, /stopped: The hook is gone\./)
  await assert.rejects(driverWith(helper(), helper('fails', { words: 'Not allowed.' })).listen({ hand: () => undefined, deaf: () => undefined }), /stopped: Not allowed\./)
})

test('a helper: nothing more goes out once the owner takes over, and a held button is let go', async () => {
  const taken = new AbortController()
  const driver = driverWith(helper())
  const drag = driver.act({ do: 'drag', from: { x: 0, y: 0 }, to: { x: 1200, y: 0 } }, taken.signal)
  setTimeout(() => { taken.abort(new Error('taken')) }, 60)
  await assert.rejects(drag, /taken/)
  await driver.letGo()
  asked = []
  await driver.shoot?.(never)
  const { count } = asked[0]
  // Down, some of the way, up, and this question. A whole one would be 14 and this question.
  assert.ok(count > 2 && count < 15, String(count))
  await driver.letGo()
  await driver.shoot?.(never)
  assert.equal(asked[1].count, count + 1)
  await assert.rejects(driver.act({ do: 'type', text: 'late' }, taken.signal), /taken/)
  await driver.close()
})

test('cuts steps into pieces', () => {
  const thing = { key: 'k', kind: 'button', name: 'Go' }
  const point = { x: 50, y: 60 }
  assert.deepEqual(piecesOf({ do: 'press', thing, point, button: 'left', times: 1 }, undefined), [{ do: 'press', key: 'k', at: point, button: 'left', count: 1 }])
  // Twice, or with the other button, only a real hand can.
  assert.deepEqual(piecesOf({ do: 'press', thing, point, button: 'left', times: 2 }, undefined), [1, 2].map(count => ({ do: 'press', at: point, button: 'left', count })))
  assert.throws(() => piecesOf({ do: 'press', thing, button: 'right', times: 1 }, undefined), /Something else lies over it/)
  assert.deepEqual(piecesOf({ do: 'type', text: 'Hi there 🍎x\r\ny\t' }, undefined), [
    { do: 'type', text: 'Hi there' }, { do: 'type', text: ' 🍎x' }, { do: 'key', key: 'Enter', held: [] }, { do: 'type', text: 'y' }, { do: 'key', key: 'Tab', held: [] },
  ])
  const view = { app: 'Notes', title: '', things: [], windows: [{ app: 'Nyx', isOverlay: true, area: { x: 0, y: 0, width: 900, height: 900 } }, { app: 'Notes', area: { x: 0, y: 0, width: 100, height: 200 } }, { app: 'Bank', area: { x: 0, y: 0, width: 800, height: 800 } }] }
  assert.deepEqual(piecesOf({ do: 'scroll', by: -1.5 }, view), [{ do: 'scroll', at: { x: 50, y: 100 }, by: -170 }, { do: 'scroll', at: { x: 50, y: 100 }, by: -85 }])
  view.windows.splice(1, 0, { app: 'Bank', area: { x: 40, y: 90, width: 20, height: 20 } })
  assert.throws(() => piecesOf({ do: 'scroll', by: 1 }, view), /Something else lies over it/)
  const drag = piecesOf({ do: 'drag', from: { x: 0, y: 0 }, to: { x: 12, y: 24 } }, undefined)
  assert.deepEqual([drag[0], drag[1], drag.at(-2), drag.at(-1), drag.length], [{ do: 'mouse', what: 'down', at: { x: 0, y: 0 } }, { do: 'mouse', what: 'move', at: { x: 1, y: 2 } }, { do: 'mouse', what: 'move', at: { x: 12, y: 24 } }, { do: 'mouse', what: 'up', at: { x: 12, y: 24 } }, 14])
})

test('Windows: says in plain words why PowerShell doesn\'t start, and hands on what it sees', async () => {
  const saying = words => openWindows({ hands: helper('fails', { words }) }).missing()
  assert.match(await saying('Add-Type : Cannot add type. Definition of new types is not supported in this language mode.'), /a rule of a company, or the virus scanner/)
  assert.match(await saying('This script contains malicious content and has been blocked by your antivirus software.'), /the virus scanner/)
  assert.match(await saying('Out of memory.\nAt line:1'), /Windows said: Out of memory\.$/)
  // The real command, on a system without PowerShell. The files that it reads have to be there.
  if (process.platform !== 'win32') assert.match(await openWindows().missing(), /needs Windows PowerShell/)
  for (const name of ['hands.cs', 'ears.cs']) assert.ok(existsSync(new URL(`../src/computer/windows/${name}`, import.meta.url)))
  const driver = openWindows({ hands: helper('answers', { missing: [], shoot: { area: { x: -5, y: 0, width: 2, height: 1 }, png: Buffer.from('a picture').toString('base64') }, apps: [{ name: 'Notepad' }], open: true }) })
  assert.equal(await driver.missing(), '')
  assert.deepEqual(await driver.shoot?.(never), { area: { x: -5, y: 0, width: 2, height: 1 }, png: Buffer.from('a picture') })
  await driver.act({ do: 'open', app: 'Notepad' }, never)
  await driver.close()
})
