/**
 * Tries the driver of this Mac or Windows PC for real: she opens a simple program, looks at it, writes, presses and
 * stops, and then somebody else's hand takes over. GitHub's checks run it. It presses and types on this very screen, so
 * don't start it on a computer that you are using.
 *
 *   node tests/real-driver.mjs [<folder for pictures>]
 *
 * When the system doesn't give the permission, it says so and ends without an error, because nobody can give it there.
 */

import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { openDesk } from '../src/computer/desk.js'
import { openDriver } from '../src/computer/driver.js'
import { readPng } from '../src/computer/picture.js'

const run = promisify(execFile)
const wait = ms => new Promise(done => setTimeout(done, ms))
const never = new AbortController().signal
const folder = mkdtempSync(join(tmpdir(), 'nyx-driver-'))
const note = join(folder, 'shopping.txt')
const pictures = process.argv[2] ?? folder
mkdirSync(pictures, { recursive: true })
writeFileSync(note, 'Milk')

const OWNER_ON_WINDOWS = "Add-Type -Namespace Try -Name Owner -MemberDefinition '[DllImport(\"user32.dll\")] public static extern void mouse_event(uint f, int x, int y, int d, UIntPtr e); [DllImport(\"user32.dll\")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);'; "
const { app, start, stop, move, escape } = {
  darwin: {
    app: 'TextEdit',
    start: () => run('/usr/bin/open', ['-a', 'TextEdit', note]),
    stop: () => run('/usr/bin/pkill', ['-x', 'TextEdit']),
    // As near to a real mouse as a program gets: into the line on which the devices speak.
    move: () => run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', "ObjC.import('CoreGraphics'); ObjC.import('unistd'); const s = $.CGEventSourceCreate(1); for (let i = 0; i < 20; i += 1) { $.CGEventPost(0, $.CGEventCreateMouseEvent(s, 5, { x: 300 + i * 5, y: 300 }, 0)); $.usleep(15000) }"]),
    escape: () => run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', "ObjC.import('CoreGraphics'); ObjC.import('unistd'); const s = $.CGEventSourceCreate(1); for (const isDown of [true, false, true, false]) { $.CGEventPost(0, $.CGEventCreateKeyboardEvent(s, 53, isDown)); $.usleep(60000) }"]),
  },
  win32: {
    app: 'Notepad',
    start: async () => { spawn('notepad.exe', [note], { detached: true, stdio: 'ignore' }).unref() },
    stop: () => run('taskkill', ['/f', '/im', 'notepad.exe']),
    move: () => run('powershell.exe', ['-NoProfile', '-Command', OWNER_ON_WINDOWS + '1..10 | ForEach-Object { [Try.Owner]::mouse_event(1, 5, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 15 }']),
    escape: () => run('powershell.exe', ['-NoProfile', '-Command', OWNER_ON_WINDOWS + '1..2 | ForEach-Object { [Try.Owner]::keybd_event(27, 1, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 40; [Try.Owner]::keybd_event(27, 1, 2, [UIntPtr]::Zero); Start-Sleep -Milliseconds 40 }']),
  },
}[process.platform] ?? {}
if (app === undefined) throw new Error('There is nothing to try on this system.')

const warn = (title, words) => { console.log(`::warning title=${title}::${words.replaceAll('\n', ' ')}`) }
async function until(what, attempt, seconds = 20) {
  for (const end = Date.now() + seconds * 1000; ; await wait(200)) {
    const found = await attempt()
    if (found) return found
    if (Date.now() > end) throw new Error(`${what} didn't happen.`)
  }
}

const driver = await openDriver()
if (driver === undefined) throw new Error('There is no driver for this system.')
/** What the server would hear. */
const told = []
const desk = openDesk({ driver, tell: event => told.push(event) })
const ask = async question => desk.answer({ id: 1, session: 'a try', ...question }, never)
const look = async (more = {}) => (await ask({ do: 'look', picture: false, whole: false, ...more })).ok
/** One step on what stands there now. A program that has just started may still change. */
async function step(name, actOn, expected) {
  let came
  for (let i = 0; i < 8; i += 1) {
    const { screen } = await look()
    const act = actOn(screen)
    if (act === undefined) { came = { note: `Nothing fits in: ${JSON.stringify(screen).slice(0, 3000)}` }; await wait(500); continue }
    came = (await ask({ do: 'act', state: screen.state, act })).ok
    if (!/The screen has changed|doesn't take the keyboard/.test(came.note ?? '')) break
    await wait(300)
  }
  if (!expected.includes(came.result)) throw new Error(`${name}: ${JSON.stringify(came)}`)
  console.log(`ok  ${name}: ${came.result}`)
}
const field = ({ things }) => things.find(({ kind }) => kind === 'text field')
const inField = async words => until(`"${words}" in the field`, async () => field((await look()).screen)?.value?.includes(words))

try {
  const lacks = await driver.missing()
  if (/System Settings|virus scanner/.test(lacks)) {
    warn('The driver was not tried', `This computer of GitHub doesn't give the permission, so nothing was pressed on it. The driver said: ${lacks}`)
    process.exitCode = 0
  } else if (lacks !== '') {
    throw new Error(lacks)
  } else {
    console.log('ok  the driver has all that it needs')
    await start()
    await until(`The start of ${app}`, async () => (await driver.look([], never)).windows?.some(window => window.app === app))
    const apps = await driver.apps()
    if (!apps.includes(app)) throw new Error(`${app} isn't in the list: ${apps.join(', ')}`)
    console.log(`ok  it knows ${apps.length} apps, and ${app} is one of them`)

    await ask({ do: 'open', apps: [app], forMs: 300_000 })
    await step(`opens ${app}`, () => ({ do: 'open', app }), ['done'])
    await inField('Milk')
    const { screen } = await look()
    console.log(`ok  it reads "${screen.title}" with ${screen.things.length} things in it`)
    await step('writes', at => field(at) && { do: 'type', at: { thing: field(at).id }, text: ', bread and 茶é' }, ['done'])
    await inField('Milk, bread and 茶é')
    await step('presses a key', () => ({ do: 'keys', keys: 'Backspace' }), ['done'])
    // A field does nothing by itself when it is pressed, so this is the mouse. That alone changes nothing to read.
    await step('presses with the mouse', at => field(at) && { do: 'press', at: { thing: field(at).id }, button: 'left', times: 1 }, ['done', 'nothing'])
    const menu = ({ things }) => things.find(({ kind, name }) => kind.startsWith('menu') && name.startsWith('File'))
    const before = (await look()).screen.things.length
    await step('opens a menu', at => menu(at) && { do: 'press', at: { thing: menu(at).id }, button: 'left', times: 1 }, ['done'])
    await until('The menu', async () => (await look()).screen.things.length > before)
    await step('closes it again', () => ({ do: 'keys', keys: 'Escape' }), ['done', 'unclear'])
    if (desk.hands !== 'her') throw new Error(`It took her own hand for the owner's: ${JSON.stringify(told)}`)
    console.log('ok  its own mouse and keys don\'t count as the owner\'s')

    try {
      const { picture } = await ask({ do: 'look', picture: true, whole: true })
      if (picture === undefined) throw new Error('There is no picture.')
      const { width, height, pixels } = readPng(picture)
      if (!pixels.some((color, i) => i % 4 !== 3 && color > 40)) throw new Error('The picture is black.')
      writeFileSync(join(pictures, `${process.platform}-driver.png`), picture)
      console.log(`ok  it takes a picture of ${app}: ${width} x ${height}`)
    } catch (error) {
      if (!/System Settings/.test(error.message)) throw error
      warn('No picture was tried', error.message)
    }

    await wait(1600)
    await move()
    await wait(300)
    if (desk.hands === 'owner') {
      console.log('ok  another hand on the mouse takes over')
      desk.giveBack()
      await escape()
      await until('The stop by Escape twice', () => told.some(({ event, why }) => event === 'over' && why === 'stopped'), 5)
      console.log('ok  Escape twice ends it')
    } else if (process.platform === 'darwin') {
      // macOS may tell even this from a device. Then only a real hand can show it.
      warn('The owner\'s hand was not tried', 'macOS didn\'t count what a program sent as a real mouse, so only a person at a Mac can try this.')
    } else {
      throw new Error('Another hand on the mouse didn\'t take over.')
    }
    await ask({ do: 'close' })
    if (desk.hands !== 'none') throw new Error('The session goes on.')
    console.log('ok  it is over')
  }
} finally {
  desk.end()
  await driver.close()
  await stop().catch(() => undefined)
  rmSync(folder, { recursive: true, force: true })
}
