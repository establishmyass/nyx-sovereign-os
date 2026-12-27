// Sees and does on a Mac what desk.js asks for: one line of JSON for each question and each answer. It decides nothing.
// osascript runs it, as JavaScript for Automation: $, Ref and ObjC reach what macOS itself brings.

for (const name of ['AppKit', 'ApplicationServices', 'Carbon', 'CoreGraphics', 'unistd']) ObjC.import(name)
for (const [name, gives, ...takes] of [
  ['AXIsProcessTrustedWithOptions', 'bool', 'id'], ['CGPreflightListenEventAccess', 'bool'], ['CGRequestListenEventAccess', 'bool'],
  ['CGPreflightScreenCaptureAccess', 'bool'], ['CGRequestScreenCaptureAccess', 'bool'], ['IsSecureEventInputEnabled', 'bool'],
  ['AXUIElementCreateApplication', 'id', 'int'], ['AXUIElementCreateSystemWide', 'id'], ['AXUIElementSetMessagingTimeout', 'int', 'id', 'float'], ['AXUIElementGetPid', 'int', 'id', 'int*'],
  ['AXUIElementCopyAttributeValue', 'int', 'id', 'id', 'id*'], ['AXUIElementCopyMultipleAttributeValues', 'int', 'id', 'id', 'unsigned int', 'id*'],
  ['AXUIElementSetAttributeValue', 'int', 'id', 'id', 'id'], ['AXUIElementPerformAction', 'int', 'id', 'id'],
  ['CFHash', 'unsigned long', 'id'], ['CFCopyDescription', 'id', 'id'], ['CFMakeCollectable', 'id', 'void *'],
  ['CGEventKeyboardSetUnicodeString', 'void', 'void *', 'unsigned long', 'void *'],
]) ObjC.bindFunction(name, [gives, takes])

// What the accessibility service answers when something doesn't work.
const [GONE, SILENT, NOTHING_THERE, NOT_KNOWN] = [-25202, -25204, -25212, -25205]
const WAIT_S = 1
const [MOST_THINGS, MOST_PARTS, MOST_LETTERS, MOST_SILENT] = [400, 2500, 2000, 3]
/** Only the arrow itself lies higher. */
const TOP_LAYER = 2147483000
const OVERLAY_LAYER = 1000
const [TO_SESSION, SHIFT, CONTROL, ALT, COMMAND, OF_THE_KEY] = [1, 0x20000, 0x40000, 0x80000, 0x100000, 0xa00000]
const HELD = { Shift: SHIFT, Control: CONTROL, Alt: ALT, Meta: COMMAND }
const KEYS = {
  Enter: 36, Tab: 48, Space: 49, Backspace: 51, Escape: 53, Insert: 114, Home: 115, PageUp: 116, Delete: 117, End: 119, PageDown: 121, ArrowLeft: 123, ArrowRight: 124, ArrowDown: 125, ArrowUp: 126,
  F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97, F7: 98, F8: 100, F9: 101, F10: 109, F11: 103, F12: 111,
}
const KINDS = {
  AXButton: 'button', AXCheckBox: 'checkbox', AXRadioButton: 'radio button', AXPopUpButton: 'menu button', AXMenuButton: 'menu button', AXMenuBarItem: 'menu', AXMenuItem: 'menu item',
  AXTextField: 'text field', AXTextArea: 'text field', AXComboBox: 'text field', AXSlider: 'slider', AXIncrementor: 'number field', AXDisclosureTriangle: 'button', AXLink: 'link', AXStaticText: 'text',
}
const NAMES = { AXCloseButton: 'Close', AXMinimizeButton: 'Minimize', AXZoomButton: 'Zoom', AXFullScreenButton: 'Full screen' }
const WANTED = ['AXRole', 'AXSubrole', 'AXTitle', 'AXDescription', 'AXValue', 'AXPlaceholderValue', 'AXFocused', 'AXSelected', 'AXPosition', 'AXSize', 'AXVisibleRows', 'AXVisibleChildren', 'AXChildren']
const wanted = $(WANTED)
const NO_ANSWER = 'The app in front doesn\'t answer.'

const workspace = $.NSWorkspace.sharedWorkspace
const files = $.NSFileManager.defaultManager
const system = $.AXUIElementCreateSystemWide()
/** With a table of its own, what the owner holds down doesn't mix into her keys, and hers don't count as the owner's. */
const source = $.CGEventSourceCreate(-1)
let owner = 0
/** What she saw last. */
let things = {}
const names = {}
/** The apps that were asked to tell what is in them. */
const asked = new Set()

const pause = ms => { $.usleep(ms * 1000) }

// ── What can be seen ──

/** A plain value, or nothing: an error of a single part comes as an object of the system. */
function plain(value) {
  if (value === undefined) return undefined
  const found = ObjC.unwrap(value)
  return ['string', 'number', 'boolean'].includes(typeof found) ? found : undefined
}
const text = value => { const found = plain(value); return typeof found === 'string' ? found.trim() : '' }
/** @returns the parts of a list, or none */
function parts(value) {
  const count = value === undefined ? 0 : Number(value.count)
  return count > 0 ? Array.from({ length: count }, (_, i) => value.objectAtIndex(i)) : []
}
/** One part of a thing, or the number of the problem. */
function attribute(element, name) {
  const found = Ref()
  const problem = Number($.AXUIElementCopyAttributeValue(element, name, found))
  return problem === 0 ? { value: found[0] } : { problem }
}
/** All that is wanted of a thing, with one question to its app. */
function readAll(element) {
  const found = Ref()
  const problem = Number($.AXUIElementCopyMultipleAttributeValues(element, wanted, 0, found))
  if (problem !== 0) return { problem }
  const values = found[0]
  return { get: name => values.objectAtIndex(WANTED.indexOf(name)) }
}
/** Places come as an object that only its description tells apart: "x:10.000000 y:20.000000". */
function numbers(value, first, second) {
  const found = new RegExp(`${first}:(-?[\\d.]+) ${second}:(-?[\\d.]+)`).exec(String(ObjC.unwrap($.CFCopyDescription(value))))
  return found === null ? undefined : [Math.round(Number(found[1])), Math.round(Number(found[2]))]
}
function areaOf(get) {
  const [at, size] = [numbers(get('AXPosition'), 'x', 'y'), numbers(get('AXSize'), 'w', 'h')]
  return at === undefined || size === undefined || size[0] <= 0 || size[1] <= 0 ? undefined : { x: at[0], y: at[1], width: size[0], height: size[1] }
}
const meets = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

/** The name that the Finder shows. It is the same whether the app runs or not. */
const nameAt = path => ObjC.unwrap(files.displayNameAtPath(path)).replace(/\.app$/, '')
function nameOf(pid, otherwise) {
  if (names[pid] === undefined) {
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid)
    if (app.isNil()) return otherwise
    names[pid] = app.bundleURL.isNil() ? ObjC.unwrap(app.localizedName) : nameAt(ObjC.unwrap(app.bundleURL.path))
  }
  return names[pid]
}
function front() {
  const pid = Ref('int')
  const { value } = attribute(system, 'AXFocusedApplication')
  if (value !== undefined && Number($.AXUIElementGetPid(value, pid)) === 0 && Number(pid[0]) > 0) return Number(pid[0])
  // The workspace only hears about another app while the loop of this process runs.
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.01))
  return Number(workspace.frontmostApplication.processIdentifier)
}
function appOf(pid) {
  const app = $.AXUIElementCreateApplication(pid)
  $.AXUIElementSetMessagingTimeout(app, WAIT_S)
  return app
}
function frontWindow(app) {
  for (const name of ['AXFocusedWindow', 'AXMainWindow']) {
    const { value, problem } = attribute(app, name)
    if (value !== undefined) return value
    if (problem === SILENT) throw new Error(NO_ANSWER)
  }
  return undefined
}

/** Every window that can be seen, the one on top first. */
function windows(overlay) {
  const all = ObjC.deepUnwrap($.CFMakeCollectable($.CGWindowListCopyWindowInfo(1 | 16, 0)))
  const found = []
  for (const item of all) {
    const [pid, layer, { X: x, Y: y, Width: width, Height: height }] = [item.kCGWindowOwnerPID, item.kCGWindowLayer, item.kCGWindowBounds]
    if (layer >= TOP_LAYER || item.kCGWindowAlpha === 0 || width < 2 || height < 2) continue
    const app = nameOf(pid, item.kCGWindowOwnerName || 'Another app')
    // Without the right to see the screen, macOS doesn't tell the title.
    const isOverlay = pid === owner && layer >= OVERLAY_LAYER && (item.kCGWindowName === undefined || item.kCGWindowName === '' || item.kCGWindowName === overlay)
    const area = { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
    found.push({ app, area: layer > 0 && item.kCGWindowOwnerName === 'Dock' ? dock(pid) ?? area : area, ...(isOverlay ? { isOverlay } : {}) })
  }
  return found
}
/** The window of the Dock is as large as the screen, and see-through but for the bar itself. */
function dock(pid) {
  for (const part of parts(attribute(appOf(pid), 'AXChildren').value)) {
    const { get } = readAll(part)
    if (get !== undefined && text(get('AXRole')) === 'AXList') return areaOf(get)
  }
  return undefined
}

function labelOf(element, get) {
  const label = text(get('AXTitle')) || text(get('AXDescription')) || text(get('AXPlaceholderValue'))
  if (label !== '') return label
  // The words beside a field are often a thing of their own.
  const beside = attribute(element, 'AXTitleUIElement').value
  return beside === undefined ? '' : text(attribute(beside, 'AXValue').value)
}
function describe(element, get, area) {
  const [role, subrole] = [text(get('AXRole')), text(get('AXSubrole'))]
  const kind = KINDS[role]
  if (kind === undefined || (area === undefined && kind !== 'menu item')) return undefined
  const takesSecret = subrole === 'AXSecureTextField'
  // For a field with hidden letters macOS gives only dots, and those stay here too.
  const value = takesSecret ? undefined : plain(get('AXValue'))
  if (kind === 'text') {
    const words = (typeof value === 'string' ? value.trim() : '') || text(get('AXTitle')) || text(get('AXDescription'))
    return words === '' ? undefined : { kind, name: words.slice(0, 300) }
  }
  const isSwitch = kind === 'checkbox' || kind === 'radio button'
  const stands = value === undefined ? undefined : isSwitch ? { 0: 'off', 1: 'on' }[Number(value)] ?? 'partly' : String(value).slice(0, MOST_LETTERS)
  const name = kind === 'text field' ? labelOf(element, get) : text(get('AXTitle')) || text(get('AXDescription')) || NAMES[subrole] || ''
  // A line between two entries of a menu.
  if (kind === 'menu item' && name === '') return undefined
  return { kind, name: name.slice(0, 300), ...(stands === undefined ? {} : { value: stands }), ...(takesSecret ? { takesSecret } : {}) }
}

/** Reads what stands in a window or a menu, in the order in which people read it. */
function reader() {
  const [list, elements] = [[], {}]
  let [seen, silent] = [0, 0]
  function read(element, frame) {
    if (list.length >= MOST_THINGS || seen >= MOST_PARTS) return
    seen += 1
    const { get, problem } = readAll(element)
    if (get === undefined) {
      if (problem === SILENT && (silent += 1) >= MOST_SILENT) throw new Error(NO_ANSWER)
      return
    }
    const [role, area] = [text(get('AXRole')), areaOf(get)]
    // What was scrolled away is still in the tree.
    if (frame !== undefined && area !== undefined && !meets(area, frame)) return
    const thing = describe(element, get, area)
    if (thing !== undefined) {
      let key = `${role}${$.CFHash(element)}`
      while (elements[key] !== undefined) key += '+'
      elements[key] = element
      list.push({ key, ...thing, ...(plain(get('AXFocused')) ? { hasKeyboard: true } : {}), ...(area === undefined ? {} : { area }) })
    }
    // The entries of a closed menu are in the tree too.
    if (role === 'AXMenuBarItem' && !plain(get('AXSelected'))) return
    if (KINDS[role] === 'text field' || role === 'AXStaticText') return
    const inside = [parts(get('AXVisibleRows')), parts(get('AXVisibleChildren')), parts(get('AXChildren'))].find(({ length }) => length > 0) ?? []
    for (const part of inside) read(part, role === 'AXScrollArea' || role === 'AXWindow' ? area ?? frame : frame)
  }
  return { read, list, elements }
}
function look({ apps, overlay }) {
  const pid = front()
  const app = nameOf(pid, 'Another app')
  const { read, list, elements } = reader()
  let title = ''
  if (apps.includes(app)) {
    const element = appOf(pid)
    // Apps that are made of web pages tell what is in them only when somebody asks for it.
    if (!asked.has(pid)) { asked.add(pid); $.AXUIElementSetAttributeValue(element, 'AXManualAccessibility', $.NSNumber.numberWithBool(true)) }
    const window = frontWindow(element)
    const bar = attribute(element, 'AXMenuBar').value
    // The first menu belongs to macOS itself: it locks the Mac, turns it off and lists what other apps opened.
    if (bar !== undefined) for (const menu of parts(attribute(bar, 'AXChildren').value).slice(1)) read(menu)
    for (const part of parts(attribute(element, 'AXChildren').value)) if (text(attribute(part, 'AXRole').value) === 'AXMenu') read(part)
    if (window !== undefined) { title = text(attribute(window, 'AXTitle').value); read(window) }
  }
  things = elements
  return { app, title, things: list, windows: windows(overlay) }
}

/** What has the keyboard now. When nobody can say, it may be a password. */
function frontNow() {
  const pid = front()
  const app = nameOf(pid, 'Another app')
  const { value, problem } = attribute(appOf(pid), 'AXFocusedUIElement')
  if (value === undefined) return { app, takesSecret: Boolean($.IsSecureEventInputEnabled()) || (problem !== NOTHING_THERE && problem !== NOT_KNOWN) }
  const { get } = readAll(value)
  if (get === undefined) return { app, takesSecret: true }
  const kind = KINDS[text(get('AXRole'))] ?? ''
  return { app, takesSecret: Boolean($.IsSecureEventInputEnabled()) || text(get('AXSubrole')) === 'AXSecureTextField', focus: { kind, name: kind === 'text field' ? labelOf(value, get) : '' } }
}
/** The screen with the window in front, for screencapture. */
function screen() {
  if (!$.CGPreflightScreenCaptureAccess()) { $.CGRequestScreenCaptureAccess(); return { isAllowed: false } }
  const app = nameOf(front(), '')
  const window = windows('').find(item => item.app === app)?.area
  const middle = window === undefined ? undefined : { x: window.x + window.width / 2, y: window.y + window.height / 2, width: 1, height: 1 }
  const screens = parts($.NSScreen.screens).map((item) => {
    const { origin, size } = $.CGDisplayBounds(Number(ObjC.unwrap(item.deviceDescription.objectForKey('NSScreenNumber'))))
    return { x: origin.x, y: origin.y, width: size.width, height: size.height }
  })
  return { isAllowed: true, area: screens.find(area => middle !== undefined && meets(area, middle)) ?? screens[0] }
}

// ── What she does ──

function mouse(kind, at, button = 0, count = 1) {
  const event = $.CGEventCreateMouseEvent(source, kind, at, button)
  $.CGEventSetIntegerValueField(event, 1, count)
  $.CGEventPost(TO_SESSION, event)
}
function key(code, flags) {
  for (const isDown of [true, false]) {
    const event = $.CGEventCreateKeyboardEvent(source, code, isDown)
    // An arrow says about itself that it is one.
    $.CGEventSetFlags(event, (Number($.CGEventGetFlags(event)) & OF_THE_KEY) | flags)
    $.CGEventPost(TO_SESSION, event)
  }
}
function type(letters) {
  for (const letter of letters) {
    const bytes = $(letter).dataUsingEncoding($.NSUTF16LittleEndianStringEncoding)
    for (const isDown of [true, false]) {
      const event = $.CGEventCreateKeyboardEvent(source, 0, isDown)
      $.CGEventSetFlags(event, 0)
      $.CGEventKeyboardSetUnicodeString(event, letter.length, bytes.bytes)
      $.CGEventPost(TO_SESSION, event)
    }
    // Some apps lose letters that come all at once.
    pause(3)
  }
}
/** Which key gives this sign on the owner's keyboard, so that Command+A is never Command+Q on another one. */
function find(sign) {
  for (const more of [0, SHIFT]) {
    for (let code = 0; code < 51; code += 1) {
      const event = $.CGEventCreateKeyboardEvent(source, code, true)
      $.CGEventSetFlags(event, COMMAND | more)
      if (ObjC.unwrap($.NSEvent.eventWithCGEvent(event).characters) === sign) return { code, more }
    }
  }
  throw new Error(`There is no key "${sign}" on this keyboard.`)
}
function press({ key: name, at, button, count }) {
  if (name !== undefined) {
    const element = thing(name)
    const problem = Number($.AXUIElementPerformAction(element, 'AXPress'))
    // An app that opens a menu or a question answers only when that is closed again. It was sent all the same.
    if (problem === 0 || problem === SILENT) return
    if (problem === GONE) throw new Error('It isn\'t there any more. Look again.')
  }
  if (at === undefined) throw new Error('Something else lies over it. Move that away first.')
  const [down, up, which] = button === 'right' ? [3, 4, 1] : [1, 2, 0]
  mouse(5, at)
  pause(15)
  mouse(down, at, which, count)
  pause(15)
  mouse(up, at, which, count)
}
function thing(name) {
  const element = things[name]
  if (element === undefined) throw new Error('It isn\'t there any more. Look again.')
  if (plain(attribute(element, 'AXEnabled').value) === false) throw new Error('It is switched off right now.')
  return element
}
function focus({ key: name }) {
  const element = thing(name)
  $.AXUIElementSetAttributeValue(element, 'AXFocused', $.NSNumber.numberWithBool(true))
  for (let i = 0; !plain(attribute(element, 'AXFocused').value); i += 1) {
    if (i === 10) throw new Error('This field doesn\'t take the keyboard by itself. Press on it first, then type without naming it.')
    pause(20)
  }
  key(KEYS.ArrowDown, COMMAND)
}
function pressKeys({ key: name, held }) {
  const flags = held.reduce((sum, item) => sum | HELD[item], 0)
  if (KEYS[name] !== undefined) { key(KEYS[name], flags); return }
  if (held.every(item => item === 'Shift')) { type([name]); return }
  const { code, more } = find(name.toLowerCase())
  key(code, flags | more)
}
function scroll({ at, by }) {
  mouse(5, at)
  // For macOS, more than 0 is up. A jump that is too long gets lost in some apps.
  for (let left = Math.abs(by); left > 0; left -= 100) {
    const event = $.CGEventCreateScrollWheelEvent2(source, 0, 1, -Math.sign(by) * Math.min(left, 100), 0, 0)
    $.CGEventSetLocation(event, at)
    $.CGEventPost(TO_SESSION, event)
    pause(5)
  }
}

// ── Questions and answers ──

function missing({ isFirst }) {
  const lacks = []
  // The first time macOS itself asks the owner, and puts Nyx on its list.
  if (!$.AXIsProcessTrustedWithOptions($({ AXTrustedCheckOptionPrompt: isFirst }))) lacks.push('accessibility')
  if (!$.CGPreflightListenEventAccess()) { lacks.push('listening'); if (isFirst) $.CGRequestListenEventAccess() }
  return lacks
}
function apps() {
  const running = parts(workspace.runningApplications).filter(app => Number(app.activationPolicy) === 0 && !app.bundleURL.isNil()).map(app => ObjC.unwrap(app.bundleURL.path))
  const home = ObjC.unwrap($.NSHomeDirectory())
  const there = ['/Applications', '/System/Applications', '/System/Applications/Utilities', '/Applications/Utilities', `${home}/Applications`]
    .flatMap(folder => (ObjC.deepUnwrap(files.contentsOfDirectoryAtPathError(folder, $())) ?? []).filter(name => name.endsWith('.app')).sort().map(name => `${folder}/${name}`))
  return [...running, ...there].map(path => ({ name: nameAt(path), path }))
}
const MOUSE = { down: 1, move: 6, up: 2 }
const ANSWERS = {
  missing, apps, look, front: frontNow, screen, press, focus, scroll,
  key: pressKeys,
  type: ({ text: letters }) => type([...letters]),
  mouse: ({ what, at }) => mouse(MOUSE[what], at),
}

// oxlint-disable-next-line no-unused-vars -- osascript calls it.
function run([ownerProcess]) {
  owner = Number(ownerProcess)
  $.AXUIElementSetMessagingTimeout(system, WAIT_S)
  // Otherwise macOS holds the owner's own mouse back for a moment after each step of hers.
  $.CGEventSourceSetLocalEventsSuppressionInterval(source, 0)
  const input = $.NSFileHandle.fileHandleWithStandardInput
  const output = $.NSFileHandle.fileHandleWithStandardOutput
  for (let rest = ''; ;) {
    const data = input.availableData
    // The app is gone.
    if (Number(data.length) === 0) return
    const lines = (rest + ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding))).split('\n')
    rest = lines.pop()
    for (const line of lines) {
      const { do: what, id, ...question } = JSON.parse(line)
      let answer
      try { answer = { id, ok: ANSWERS[what](question) ?? true } } catch (error) { answer = { id, error: error.message } }
      output.writeData($(`${JSON.stringify(answer)}\n`).dataUsingEncoding($.NSUTF8StringEncoding))
    }
  }
}
