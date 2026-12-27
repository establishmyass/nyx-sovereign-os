/**
 * As much of a Mac as the scripts in src/computer/mac touch, with one app that has a few things in its window. It runs a
 * script the way osascript does: node fake-mac.mjs <script> <words for it>. What the script sends to the system goes
 * into the file NYX_FAKE_LOG, and NYX_FAKE_WORLD changes the world.
 */

import { appendFileSync, readFileSync, readSync, writeSync } from 'node:fs'
import vm from 'node:vm'

const [, , script, ...words] = process.argv
const world = { isTrusted: true, isHeard: true, isScreenAllowed: true, isSilent: false, isSecure: false, frontPid: 100, titles: true, hands: [], ...JSON.parse(process.env.NYX_FAKE_WORLD ?? '{}') }
const log = what => { if (process.env.NYX_FAKE_LOG) appendFileSync(process.env.NYX_FAKE_LOG, JSON.stringify(what) + '\n') }

// ── The bridge: objects of the system, and what comes out of them ──

const nil = { isNil: () => true }
class Boxed { constructor(js) { this.js = js } isNil() { return false } dataUsingEncoding(encoding) { return { bytes: { text: this.js, encoding }, length: this.js.length } } }
const box = value => value === undefined ? nil : Array.isArray(value) ? { isNil: () => false, count: value.length, objectAtIndex: i => value[i] instanceof Object ? value[i] : box(value[i]), all: value } : value instanceof Object ? value : new Boxed(value)
const unwrap = value => value instanceof Boxed ? value.js : value === nil ? undefined : value
const problemObject = { isError: true }

// ── An app ──

let count = 0
class Element { constructor(role, more = {}, inside = []) { Object.assign(this, { role, hash: 1000 + (count += 1), inside, area: [60, 60 + count * 20, 100, 18], ...more }) } }
const bold = new Element('AXButton', { title: 'Bold', presses: true, onPress: () => { page.title = 'Bold letters' } })
const off = new Element('AXButton', { title: 'Send', presses: true, isOff: true })
const label = new Element('AXStaticText', { value: 'Title' })
const field = new Element('AXTextField', { value: 'Milk', beside: label })
const secret = new Element('AXTextField', { subrole: 'AXSecureTextField', title: 'Key', value: '••••' })
const code = new Element('AXTextField', { title: 'Verification code', value: '123456' })
const away = new Element('AXButton', { title: 'Far below', area: [60, 5000, 50, 20] })
const page = new Element('AXWindow', { title: 'Shopping', area: [50, 50, 400, 500] }, [bold, off, label, field, secret, code, new Element('AXScrollArea', { area: [50, 400, 400, 100] }, [away])])
const save = new Element('AXMenuItem', { title: 'Save', presses: true })
const fileMenu = new Element('AXMenuBarItem', { title: 'File', presses: true, onPress: () => { fileMenu.isOpen = true } }, [new Element('AXMenu', {}, [save, new Element('AXMenuItem', { title: '' })])])
const bar = new Element('AXMenuBar', {}, [new Element('AXMenuBarItem', { title: 'Apple', isOpen: true }, [new Element('AXMenu', {}, [new Element('AXMenuItem', { title: 'Shut Down' })])]), fileMenu])
const notes = new Element('AXApplication', { pid: 100, window: page, bar }, [page, bar])
const bank = new Element('AXApplication', { pid: 200, window: new Element('AXWindow', { title: 'Account 4711' }) })
const dock = new Element('AXApplication', { pid: 300 }, [new Element('AXList', { area: [200, 740, 600, 60] })])
const system = { isSystem: true }
const byPid = { 100: notes, 200: bank, 300: dock }
let focused

const areas = { AXPosition: element => ({ words: `x:${element.area[0]}.000000 y:${element.area[1]}.000000` }), AXSize: element => ({ words: `w:${element.area[2]}.000000 h:${element.area[3]}.000000` }) }
function attribute(element, name) {
  if (element.isSystem) return name === 'AXFocusedApplication' ? byPid[world.frontPid] : undefined
  return {
    AXRole: element.role, AXSubrole: element.subrole, AXTitle: element.title, AXValue: element.value, AXFocused: element === focused, AXSelected: element.isOpen === true, AXEnabled: element.isOff !== true,
    AXChildren: element.inside, AXFocusedWindow: element.window, AXMenuBar: element.bar, AXTitleUIElement: element.beside, AXFocusedUIElement: element.role === 'AXApplication' ? focused : undefined,
    ...(name in areas ? { [name]: areas[name](element) } : {}),
  }[name]
}

const letters = {}
'abcdefghijklmnopqrstuvwxyz'.split('').forEach((letter, i) => { letters[i] = letter })
const events = { 5: 'move', 1: 'down', 2: 'up', 6: 'drag', 3: 'right down', 4: 'right up' }
const functions = {
  AXIsProcessTrustedWithOptions: ({ AXTrustedCheckOptionPrompt }) => { if (AXTrustedCheckOptionPrompt) log('asked for accessibility'); return world.isTrusted },
  CGPreflightListenEventAccess: () => world.isHeard, CGRequestListenEventAccess: () => { log('asked for listening'); return false },
  CGPreflightScreenCaptureAccess: () => world.isScreenAllowed, CGRequestScreenCaptureAccess: () => { log('asked for the screen'); return false },
  IsSecureEventInputEnabled: () => world.isSecure,
  AXUIElementCreateApplication: pid => byPid[pid], AXUIElementCreateSystemWide: () => system, AXUIElementSetMessagingTimeout: () => 0,
  AXUIElementGetPid: (element, ref) => { ref[0] = element.pid; return 0 },
  AXUIElementCopyAttributeValue(element, name, ref) {
    if (world.isSilent && !element.isSystem) return -25204
    const value = attribute(element, name)
    if (value === undefined) return -25212
    ref[0] = box(value)
    return 0
  },
  AXUIElementCopyMultipleAttributeValues(element, names, options, ref) {
    ref[0] = box(names.all.map((name) => { const value = attribute(element, name); return value === undefined ? problemObject : box(value) }))
    return 0
  },
  AXUIElementSetAttributeValue(element, name) { if (name === 'AXFocused') focused = element; return 0 },
  AXUIElementPerformAction(element, action) {
    if (action !== 'AXPress' || !element.presses) return -25206
    log(['AXPress', element.title])
    element.onPress?.()
    return 0
  },
  CFHash: element => element.hash, CFCopyDescription: value => box(value.words ?? 'an error'), CFMakeCollectable: value => value,
  CGWindowListCopyWindowInfo: () => [
    { kCGWindowOwnerPID: 400, kCGWindowOwnerName: 'Window Server', kCGWindowLayer: 2147483630, kCGWindowAlpha: 1, kCGWindowBounds: { X: 70, Y: 70, Width: 20, Height: 20 } },
    { kCGWindowOwnerPID: Number(words[0]), kCGWindowOwnerName: 'Nyx', kCGWindowLayer: 1000, kCGWindowAlpha: 1, kCGWindowBounds: { X: 0, Y: 0, Width: 1000, Height: 800 }, ...(world.titles ? { kCGWindowName: 'Nyx is using this computer' } : {}) },
    { kCGWindowOwnerPID: 300, kCGWindowOwnerName: 'Dock', kCGWindowLayer: 20, kCGWindowAlpha: 1, kCGWindowBounds: { X: 0, Y: 0, Width: 1000, Height: 800 } },
    { kCGWindowOwnerPID: 200, kCGWindowOwnerName: 'Bank', kCGWindowLayer: 0, kCGWindowAlpha: 0, kCGWindowBounds: { X: 0, Y: 0, Width: 1000, Height: 800 } },
    { kCGWindowOwnerPID: 100, kCGWindowOwnerName: 'Notes', kCGWindowLayer: 0, kCGWindowAlpha: 1, kCGWindowBounds: { X: 50, Y: 50, Width: 400, Height: 500 } },
    { kCGWindowOwnerPID: 200, kCGWindowOwnerName: 'Bank', kCGWindowLayer: 0, kCGWindowAlpha: 1, kCGWindowBounds: { X: 0, Y: 0, Width: 900, Height: 700 } },
  ],
  CGDisplayBounds: () => ({ origin: { x: 0, y: 0 }, size: { width: 1000, height: 800 } }),
  CGEventSourceCreate: () => ({}), CGEventSourceSetLocalEventsSuppressionInterval: () => undefined,
  CGEventCreateMouseEvent: (source, kind, at, button) => ({ kind: events[kind], at, button }),
  CGEventSetIntegerValueField: (event, name, value) => { event.count = value },
  CGEventCreateKeyboardEvent: (source, key, isDown) => ({ key, isDown, flags: key >= 123 ? 0xa00000 : 0 }),
  CGEventSetFlags: (event, flags) => { event.flags = flags }, CGEventGetFlags: event => event.flags, CGEventSetLocation: (event, at) => { event.at = at },
  CGEventKeyboardSetUnicodeString: (event, length, { text, encoding }) => { event.text = text.slice(0, length); event.encoding = encoding },
  CGEventCreateScrollWheelEvent2: (source, unit, wheels, by) => ({ kind: 'wheel', by }),
  CGEventPost(tap, event) {
    log([tap, event])
    if (event.text !== undefined && event.isDown && focused !== undefined) focused.value += event.text
  },
  // The owner's own hands, for the ears: one table of numbers after the other.
  CGEventSourceCounterForEventType: (state, kind) => { if (state !== 1) throw new Error('That counts hers too.'); return handsNow()?.[kind] ?? 0 },
  CGEventSourceKeyState: () => handsNow()?.escape === true,
  usleep: (time) => { looks += 1; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, time / 1000) }, getppid: () => world.isStaying || looks < world.hands.length ? 1 : 2,
}
let looks = 0
const handsNow = () => world.hands[Math.min(looks, world.hands.length - 1)]
function nextWords() {
  const piece = Buffer.alloc(65536)
  let length = 0
  // The end of it counts as an error on some systems.
  try { length = readSync(0, piece) } catch (error) { if (error.code !== 'EOF') throw error }
  return { length, words: piece.toString('utf8', 0, length) }
}

const appNames = { 100: '/Applications/Notes.app', 200: '/Applications/Bank.app' }
const running = pid => ({ isNil: () => false, activationPolicy: 0, processIdentifier: pid, bundleURL: { isNil: () => false, path: box(appNames[pid]) } })
const $ = Object.assign(value => value === undefined ? nil : typeof value === 'object' && !Array.isArray(value) ? value : box(value), functions, {
  NSUTF8StringEncoding: 4, NSUTF16LittleEndianStringEncoding: 0x94000100,
  NSNumber: { numberWithBool: value => value }, NSHomeDirectory: () => box('/Users/owner'),
  NSDate: { dateWithTimeIntervalSinceNow: () => ({}) }, NSRunLoop: { currentRunLoop: { runUntilDate: () => undefined } },
  NSWorkspace: { sharedWorkspace: { runningApplications: box([running(200), running(100)]), get frontmostApplication() { return running(world.frontPid) } } },
  NSRunningApplication: { runningApplicationWithProcessIdentifier: pid => pid in appNames ? running(pid) : nil },
  NSFileManager: { defaultManager: {
    displayNameAtPath: path => box(path.split('/').at(-1)),
    contentsOfDirectoryAtPathError: folder => folder === '/Applications' ? ['Notes.app', 'Mail.app', 'Read me.txt'] : nil,
  } },
  NSScreen: { screens: box([{ deviceDescription: { objectForKey: () => box(1) } }]) },
  NSEvent: { eventWithCGEvent: ({ key, flags }) => ({ characters: box(flags & 0x20000 ? undefined : letters[key] ?? '') }), mouseLocation: { x: 0, y: 0 } },
  NSString: { alloc: { initWithDataEncoding: ({ words: found }) => box(found) } },
  NSFileHandle: {
    fileHandleWithStandardInput: { get availableData() { return nextWords() } },
    fileHandleWithStandardOutput: { writeData: ({ bytes }) => { writeSync(1, bytes.text) } },
  },
})
const context = vm.createContext({
  $, Ref: () => ({}),
  ObjC: { import: () => undefined, bindFunction: (name) => { if (!(name in functions)) throw new Error('This Mac has no ' + name) }, unwrap, deepUnwrap: value => value === nil ? undefined : unwrap(value) },
})
new vm.Script(readFileSync(script, 'utf8'), { filename: script }).runInContext(context)
context.run(words)
