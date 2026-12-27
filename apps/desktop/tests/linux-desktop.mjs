/**
 * The real driver for Linux on a real X11 desktop that nobody sees, with a program of its own: everything that she does,
 * and what the owner's hands do to it. GitHub's checks run this. It moves the mouse, so never start it on a desktop
 * that somebody uses.
 *
 *   xvfb-run -a -s '-screen 0 1280x900x24' dbus-run-session -- sh -c 'openbox & exec node tests/linux-desktop.mjs'
 *
 * It needs xvfb, openbox, dbus, at-spi2-core, xdotool and python3 with GTK 3.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { openDesk } from '../src/computer/desk.js'
import { openDriver } from '../src/computer/linux.js'
import { readPng } from '../src/computer/picture.js'

if (process.env.DISPLAY === undefined || process.env.WAYLAND_DISPLAY !== undefined) throw new Error('This needs an X11 desktop of its own.')
const folder = mkdtempSync(join(tmpdir(), 'nyx-linux-desktop-'))
mkdirSync(join(folder, 'applications'))
for (const name of ['Letters', 'Bank']) writeFileSync(join(folder, 'applications', `${name}.desktop`), `[Desktop Entry]\nType=Application\nName=${name}\nExec=python3 "${fileURLToPath(new URL('support/form.py', import.meta.url))}" ${name}\nStartupWMClass=${name}\n`)
/** What a person does. For the screen it is another program, and so not hers. */
const person = (...what) => { execFileSync('xdotool', what.map(String), { stdio: 'ignore' }) }

const driver = await openDriver({ ...process.env, XDG_DATA_HOME: folder, XDG_SESSION_TYPE: 'x11' })
/** @type {any[]} */
const told = []
const desk = openDesk({ driver, tell: event => told.push(event) })
const never = new AbortController().signal
/** @returns {Promise<any>} */
const ask = async question => desk.answer({ id: 1, session: 's', ...question }, never)
const look = async (picture = false) => { const { ok, picture: png } = await ask({ do: 'look', picture, whole: true }); return { ...ok.screen, png: png === undefined ? undefined : readPng(png) } }
const act = async (step, screen) => { const { state } = screen ?? await look(); return (await ask({ do: 'act', state, act: step })).ok }
const press = (at, more = {}) => ({ do: 'press', at, button: 'left', times: 1, ...more })
const named = (screen, name, kind) => { const found = screen.things.find(thing => thing.name === name && (kind === undefined || thing.kind === kind)); assert.ok(found, `${name} is missing in ${JSON.stringify(screen.things)}`); return { thing: found.id } }
const says = async (words) => { const { things } = await look(); assert.ok(things.some(({ name }) => name === words), `"${words}" is missing in ${JSON.stringify(things.map(({ name }) => name))}`) }
const ok = words => { console.log(`ok  ${words}`) }
const begin = async () => { await ask({ do: 'open', apps: ['Letters'], forMs: 120_000 }); assert.equal(desk.hands, 'her') }

try {
  // The window manager starts beside this program.
  for (let i = 0; i < 50 && await driver.missing() !== ''; i += 1) await pause(200)
  assert.equal(await driver.missing(), '')
  const apps = await driver.apps()
  assert.ok(apps.includes('Letters') && apps.includes('Bank'), String(apps))
  await begin()
  assert.deepEqual(await act({ do: 'open', app: 'Letters' }), { result: 'done' })
  let screen = await look()
  assert.deepEqual([screen.app, screen.title], ['Letters', 'Letters window'])
  ok('opens an allowed program and sees what stands in it')

  assert.equal((await act({ do: 'type', at: named(screen, 'Title', 'text field'), text: 'Grüße, 你好 и €5' })).result, 'done')
  assert.equal((await act(press(named(screen, 'Save')))).result, 'done')
  await says('Saved Grüße, 你好 и €5')
  ok('writes letters of any language and presses a button')

  assert.equal((await act({ do: 'keys', keys: 'Shift+Tab' })).result, 'unclear')
  assert.equal((await act(press(named(screen, 'File')))).result, 'done')
  screen = await look()
  assert.equal((await act(press(named(screen, 'Print')))).result, 'done')
  await says('Printed')
  ok('opens a menu and chooses from it')

  screen = await look()
  const secret = named(screen, 'Secret', 'password field')
  assert.equal((await act({ do: 'type', at: secret, text: 'x' })).result, 'refused')
  person('key', 'alt+s', 'Tab')
  await pause(200)
  desk.giveBack()
  person('search', '--name', 'Letters window', 'windowfocus')
  // The owner writes a password, and what she sees of it is that there is one.
  assert.equal(await act({ do: 'keys', keys: 'Alt+S' }).then(({ result }) => result !== 'refused'), true)
  assert.match((await act({ do: 'type', text: 'x' })).note, /only the owner writes it/)
  person('type', 'hunter2')
  await pause(200)
  assert.equal(desk.hands, 'owner')
  desk.giveBack()
  assert.ok(!JSON.stringify(await look()).includes('hunter2'))
  ok('never writes a password, and never reads one')

  await pause(1600)
  screen = await look(true)
  const { png } = screen
  const blue = (() => { for (let y = 0; y < png.height; y += 1) for (let x = 0; x < png.width; x += 1) { const at = (y * png.width + x) * 4; if (png.pixels[at] === 0 && png.pixels[at + 1] === 102 && png.pixels[at + 2] === 255) return { x, y } } return undefined })()
  assert.ok(blue, 'The picture doesn\'t show the blue paper.')
  assert.equal((await act({ do: 'drag', at: { x: blue.x + 20, y: blue.y + 20 }, to: { x: blue.x + 120, y: blue.y + 40 } }, screen)).result, 'done')
  await says('Dragged 100')
  screen = await look(true)
  assert.equal((await act({ do: 'scroll', at: { x: blue.x + 20, y: blue.y + 20 }, by: -0.2 }, screen)).result, 'done')
  await says('Scrolled up')
  assert.equal(desk.hands, 'her')
  ok('finds a place in a picture, drags and scrolls there, and doesn\'t take her own hands for the owner\'s')

  screen = await look()
  const typing = act({ do: 'type', at: named(screen, 'Title', 'text field'), text: 'z'.repeat(400) }, screen)
  await Promise.all([assert.rejects(typing, /took over during this step/), pause(500).then(() => { person('mousemove_relative', 60, 0) })])
  assert.deepEqual(told.splice(0).at(-1), { event: 'hands', session: 's', to: 'owner' })
  await assert.rejects(look(), /The owner has mouse and keyboard/)
  desk.giveBack()
  const written = (await look()).things.find(({ name, kind }) => name === 'Title' && kind === 'text field').value
  await pause(300)
  assert.equal((await look()).things.find(({ name, kind }) => name === 'Title' && kind === 'text field').value, written)
  assert.ok(written.length < 400)
  ok('stops in the middle of a word when the owner moves the mouse')

  assert.match((await act({ do: 'open', app: 'Bank' })).note, /didn't allow Bank/)
  await driver.act({ do: 'open', app: 'Bank' }, never)
  screen = await look(true)
  assert.deepEqual([screen.app, screen.title, screen.things, screen.png], ['Bank', '', [], undefined])
  assert.match((await act({ do: 'keys', keys: 'a' }, screen)).note, /Bank is in front/)
  assert.equal((await act({ do: 'open', app: 'Letters' })).result, 'done')
  ok('sees nothing of another program, and does nothing in it')

  // Bank lies over the middle of Letters, and Letters keeps the keyboard.
  const [, left, top] = /Position: (-?\d+),(-?\d+)/.exec(execFileSync('xdotool', ['search', '--name', 'Letters window', 'getwindowgeometry'], { encoding: 'utf8' })) ?? []
  person('search', '--name', 'Bank window', 'windowmove', Number(left) + 80, Number(top) + 60, 'windowraise')
  await pause(300)
  screen = await look()
  assert.equal(screen.app, 'Letters')
  assert.match((await act({ do: 'scroll', by: 1 }, screen)).note, /Something else lies over it/)
  screen = await look()
  const writing = act({ do: 'type', at: named(screen, 'Title', 'text field'), text: 'w'.repeat(300) }, screen)
  await Promise.all([writing.then(({ result }) => { assert.equal(result, 'partly') }), pause(700).then(() => { person('search', '--name', 'Bank window', 'windowfocus') })])
  const taken = (await driver.look(['Bank'], never)).things.find(({ name, kind }) => name === 'Title' && kind === 'text field').value
  // One letter may be on its way already.
  assert.ok(taken.length <= 2, `Bank got "${taken}"`)
  assert.equal(desk.hands, 'her')
  assert.equal((await act({ do: 'open', app: 'Letters' })).result, 'done')
  ok('scrolls nothing in a window that lies over hers, and stops in the middle of a text when one takes the keyboard')

  await pause(1600)
  person('key', 'Escape')
  person('key', 'Escape')
  await pause(100)
  assert.deepEqual([desk.hands, told.at(-1)], ['none', { event: 'over', session: 's', why: 'stopped' }])
  await assert.rejects(look(), /over/)
  ok('ends when the owner presses Escape twice')
} finally {
  await driver.close()
  for (const name of ['Letters', 'Bank']) { try { execFileSync('pkill', ['-f', `form.py.* ${name}$`]) } catch { /* It isn't there. */ } }
  rmSync(folder, { recursive: true, force: true })
}
process.exit(0)
