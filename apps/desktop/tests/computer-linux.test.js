import assert from 'node:assert/strict'
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apart, readCommand, readEntry } from '../src/computer/linux/apps.js'
import { openBus, placeOf, readMessage, variant, writeMessage } from '../src/computer/linux/dbus.js'
import { isHand, openDevices, readHand } from '../src/computer/linux/devices.js'
import { openHand } from '../src/computer/linux/desktop.js'
import { openHands, strokeFor } from '../src/computer/linux/hands.js'
import { signOf } from '../src/computer/linux/signs.js'
import { keyOf, openTree, refOf } from '../src/computer/linux/tree.js'
import { openWindows } from '../src/computer/linux/windows.js'
import { settle } from '../src/computer/linux/x11-desktop.js'
import { readAuthority, readDisplay } from '../src/computer/linux/x11.js'

const never = new AbortController().signal
const isWindows = process.platform === 'win32'
const pause = ms => new Promise((done) => { setTimeout(done, ms) })

// ── D-Bus ──

test('writes and reads every kind of value that D-Bus has here', () => {
  const sig = 'ybnqiuxtdsogasa(so)a{sv}(iiii)v'
  const args = [7, true, -3, 65_535, -70_000, 4_000_000_000, -5, 9_000_000_000, 1.5, 'Grüße 你好', '/a/b', 'a{sv}', ['x', ''], [['n', '/p'], ['m', '/q']], { one: variant('u', 1), more: variant('as', ['z']) }, [1, -2, 3, 4], variant('(so)', ['s', '/o'])]
  const bytes = writeMessage({ type: 1, serial: 9, fields: [[1, 'o', '/there'], [3, 's', 'Do']], sig, args })
  assert.equal(readMessage(bytes.subarray(0, bytes.length - 1)), undefined)
  const message = readMessage(Buffer.concat([bytes, bytes]))
  assert.deepEqual([message?.size, message?.serial, message?.path, message?.member], [bytes.length, 9, '/there', 'Do'])
  assert.deepEqual(message?.args(), [...args.slice(0, 14), { one: 1, more: ['z'] }, [1, -2, 3, 4], ['s', '/o']])
})

test('finds where the bus listens', () => {
  assert.equal(placeOf('unix:path=/run/user/1000/bus,guid=af'), '/run/user/1000/bus')
  assert.equal(placeOf('tcp:host=x,port=1;unix:abstract=/tmp/dbus-%41,guid=1'), '\0/tmp/dbus-A')
  assert.throws(() => placeOf('tcp:host=x,port=1'), /can't be reached/)
})

// ── What the programs say ──

/** AtspiStateType, the ones that count here. */
const [ACTIVE, EDITABLE, ENABLED, FOCUSED, SHOWING, LINES] = [1, 7, 8, 12, 25, 17]
const CHECKED = 4

/**
 * A bus with one program on it, which has the window that a test describes.
 * @param {import('node:test').TestContext} t @param {any} top @param {(member: string, id: number, args: any[]) => any} [did]
 */
async function serve(t, top, did = () => undefined) {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-bus-'))
  const path = join(folder, 'bus')
  /** @type {any[]} */
  const nodes = []
  const add = (node) => { nodes.push(node); node.id = nodes.length - 1; for (const child of node.has ?? []) add(child) }
  add(top)
  const ref = node => [':1.7', `/n/${node.id}`]
  /** @returns {[string, any[]]} */
  function answer(at, member, args) {
    const node = nodes[Number(/^\/n\/(\d+)$/.exec(at)?.[1] ?? -1)]
    if (member === 'Hello') return ['s', [':1.9']]
    if (member === 'GetAddress') return ['s', [`unix:path=${path}`]]
    if (member === 'GetConnectionUnixProcessID') return ['u', [4242]]
    if (member === 'GetChildren') return ['a(so)', [node === undefined ? at.endsWith('root') ? [[':1.7', '/program']] : [ref(nodes[0])] : (node.has ?? []).map(ref)]]
    if (member === 'Get' && args[1] === 'IsEnabled') return ['v', [variant('b', true)]]
    if (member === 'Get') return ['v', [{ Name: variant('s', node?.name ?? 'program'), CharacterCount: variant('i', [...(node?.text ?? '')].length), CaretOffset: variant('i', 0), ChildCount: variant('i', node?.count ?? 0), Description: variant('s', ''), CurrentValue: variant('d', 5) }[args[1]]]]
    if (member === 'GetState') { const words = [0, 0]; for (const state of [SHOWING, ENABLED, ...(node.states ?? [])]) words[state >> 5] = (words[state >> 5] | (1 << (state & 31))) >>> 0; return ['au', [node.isAway ? [0, 0] : words]] }
    if (member === 'GetRole') return ['u', [node.role]]
    if (member === 'GetInterfaces') return ['as', [['Accessible', ...(node.text === undefined ? [] : ['Text', 'EditableText'])].map(face => `org.a11y.atspi.${face}`)]]
    if (member === 'GetExtents') return ['(iiii)', [node.area ?? [10, 20, 30, 40]]]
    if (member === 'GetAttributes') return ['a{ss}', [{ toolkit: node.toolkit ?? 'gtk' }]]
    if (member === 'GetRelationSet') return ['a(ua(so))', [node.labelledBy === undefined ? [] : [[2, [ref(nodes.find(one => one.name === node.labelledBy))]]]]]
    if (member === 'GetText') return ['s', [[...node.text].slice(args[0], args[1]).join('')]]
    if (member === 'GetActions') return ['a(sss)', [(node.actions ?? []).map(name => [name, '', ''])]]
    return ['b', [did(member, node?.id, args) ?? true]]
  }
  const server = createServer((line) => {
    let [rest, isIn, serial] = [Buffer.alloc(0), false, 0]
    line.on('error', () => undefined)
    line.on('data', (data) => {
      rest = Buffer.concat([rest, data])
      if (!isIn) {
        const begin = rest.indexOf('BEGIN\r\n')
        if (begin < 0) { line.write('OK 0123\r\n'); return }
        isIn = true
        rest = rest.subarray(begin + 7)
      }
      for (let message = readMessage(rest); message !== undefined; message = readMessage(rest)) {
        const [sig, args] = answer(message.path, message.member, message.args())
        rest = rest.subarray(message.size)
        line.write(writeMessage({ type: 2, serial: serial += 1, fields: [[5, 'u', message.serial], [6, 's', ':1.9']], sig, args }))
      }
    })
  })
  await new Promise((done) => { server.listen(path, () => { done(undefined) }) })
  const session = await openBus(`unix:path=${path}`)
  const tree = await openTree(session)
  t.after(() => { tree.close(); session.close(); server.close(); rmSync(folder, { recursive: true, force: true }) })
  return {
    tree, idOf: name => nodes.find(node => node.name === name).id,
    page: async () => { const { node, isWhole } = await tree.read({ bus: ':1.7', path: '/n/0' }, never, 0); return tree.describe(/** @type {any} */ (node), isWhole, true) },
  }
}

const label = name => ({ role: 29, name })
const field = (name, text = '', more = {}) => ({ role: 61, name, text, states: [EDITABLE], ...more })
/** @param {any[]} has */
const windowWith = (...has) => ({ role: 23, name: 'A window', states: [ACTIVE], has })

test('finds the program and its window, and lists what stands in it', { skip: isWindows }, async t => {
  const { tree, page } = await serve(t, windowWith(
    { role: 39, name: '', has: [label('Name'), field('', 'Ada', { labelledBy: 'Name', states: [EDITABLE, FOCUSED] })] },
    { role: 43, name: 'Save', has: [label('Save')] },
    { role: 7, name: 'Remember me', states: [CHECKED] },
    { role: 32, name: '', has: [label('A row'), label('with words')] },
    { role: 43, name: 'Elsewhere', isAway: true },
    { role: 73, name: '', text: 'A paragraph.' },
  ))
  const [program] = await tree.programs()
  assert.deepEqual([program?.pid, program?.name], [4242, 'program'])
  assert.deepEqual((await tree.windowsOf(/** @type {any} */ (program))).map(({ name, isActive }) => [name, isActive]), [['A window', true]])
  const { things, takesSecret } = await page()
  assert.deepEqual(things.map(({ kind, name, value, hasKeyboard }) => [kind, name, value, hasKeyboard]), [
    ['text', 'Name', undefined, undefined], ['text field', 'Name', 'Ada', true], ['button', 'Save', undefined, undefined], ['checkbox', 'Remember me', 'on', undefined],
    ['list item', 'A row, with words', undefined, undefined], ['text', 'A paragraph.', undefined, undefined],
  ])
  assert.deepEqual([things[0]?.area, takesSecret], [{ x: 10, y: 20, width: 30, height: 40 }, false])
})

test('knows a field for a password or a code, and never reads it', { skip: isWindows }, async t => {
  const secrets = [
    { role: 40, name: 'Word', text: 'hunter2' }, field('Password', 'hunter2'), field('Your PIN', '1234'), field('Enter code', '1'), field('验证码', '1'), field('Dots', '•••••••'),
    { role: 60, name: 'Terminal', text: '$ sudo ls\n[sudo] password for ada: ' },
  ]
  const { page } = await serve(t, windowWith(
    ...secrets, field('Zip code', '94110'), field('Pinboard', 'x'), { role: 60, name: 'Shell', text: '$ ls' },
    { role: 39, name: '', has: [label('Passphrase'), field('', 'hunter2')] },
    { role: 39, name: '', has: [{ role: 39, name: '', has: [field('Shows', 'hunter2')] }, { role: 43, name: 'Show Password' }] },
    // What GTK 4 says of an old kind of field, with letters that the screen doesn't show.
    { role: 39, name: '', has: [{ role: 43, name: 'Go' }, field('', 'hunter2', { toolkit: 'GTK' }), field('', 'A letter', { toolkit: 'GTK', states: [EDITABLE, LINES] })] },
  ))
  const { things, takesSecret } = await page()
  const fields = things.filter(({ kind }) => /field|terminal/.test(kind))
  assert.deepEqual(fields.map(thing => thing.takesSecret === true), [...secrets.map(() => true), false, false, false, true, true, true, false])
  assert.ok(!JSON.stringify(things).includes('hunter2'))
  // Nobody has the keyboard, and there is such a field. So nobody can say where letters would go.
  assert.equal(takesSecret, true)
})

test('says that nobody knows when the keyboard is on something without a kind, or on a password', { skip: isWindows }, async t => {
  for (const [node, expected] of /** @type {const} */ ([[{ role: 18, name: '', states: [FOCUSED] }, true], [{ role: 40, name: 'P', text: '', states: [FOCUSED] }, true], [field('N', '', { states: [EDITABLE, FOCUSED] }), false], [{ role: 43, name: 'OK', states: [FOCUSED] }, false]])) {
    const { page } = await serve(t, windowWith(node, label('x')))
    assert.equal((await page()).takesSecret, expected, JSON.stringify(node))
  }
})

test('presses with the program\'s own action, and nothing after it was stopped', { skip: isWindows }, async t => {
  /** @type {any[]} */
  const did = []
  const { tree, idOf } = await serve(t, windowWith({ role: 43, name: 'Save', actions: ['menu.popup', 'Click'] }, { role: 32, name: 'Row', actions: ['Activate'] }, field('Name', '', { actions: ['Activate'] })), (member, id, args) => { if (/^(?:Do|Insert|Delete|Set)/.test(member)) did.push([member, id, ...args]) })
  const at = name => ({ bus: ':1.7', path: `/n/${idOf(name)}` })
  assert.equal(await tree.press(at('Save'), false, never), true)
  assert.deepEqual(did.splice(0), [['DoAction', idOf('Save'), 1]])
  // One click only chooses a row, and its action opens it. A click in a field is no Enter.
  assert.deepEqual([await tree.press(at('Row'), false, never), await tree.press(at('Row'), true, never), await tree.press(at('Name'), true, never)], [false, true, false])
  assert.equal(did.splice(0).length, 1)
  await assert.rejects(tree.press(at('Save'), false, AbortSignal.abort(new Error('stopped'))), /stopped/)
  await assert.rejects(tree.insert(at('Name'), 'x', AbortSignal.abort(new Error('stopped'))), /stopped/)
  assert.deepEqual(did, [])
  assert.deepEqual(refOf(keyOf(at('Save'))), at('Save'))
})

// ── Places ──

test('turns what GTK 4 counts from its window into places on the screen', () => {
  const node = (role, [x, y, width, height], children = []) => /** @type {any} */ ({ role, name: '', states: [], faces: [], words: '', ref: {}, area: { x, y, width, height }, children })
  const window = (area, whole = area) => /** @type {any} */ ({ area, whole, inner: whole })
  // Its content lies 5 in from the corner, and an open list is a window of its own.
  const top = node(23, [-5, -5, 420, 446], [node(39, [-5, -5, 410, 436], [node(43, [5, 246, 390, 34]), node(98, [9, 429, 392, 131], [node(39, [9, 429, 390, 123], [node(32, [15, 466, 378, 37])])])])])
  const list = window({ x: 19, y: 618, width: 392, height: 131 })
  const [content] = settle(top, window({ x: 4, y: 177, width: 420, height: 446 }), [list]).children
  assert.deepEqual(content?.children[0]?.area, { x: 19, y: 433, width: 390, height: 34 })
  assert.deepEqual(content?.children[1]?.area, list.area)
  assert.deepEqual(content?.children[1]?.children[0]?.children[0]?.area, { x: 26, y: 659, width: 378, height: 37 })
  // A screen with fine points counts twice as many.
  const [fine] = settle(node(23, [0, 0, 200, 100], [node(43, [0, 0, 200, 100], [node(43, [10, 10, 20, 20])])]), window({ x: 100, y: 100, width: 400, height: 200 }), []).children
  assert.deepEqual(fine?.children[0]?.area, { x: 120, y: 120, width: 40, height: 40 })
})

// ── Keys ──

test('finds the key for a letter in the layout that is on', () => {
  // Two layouts, and the third level behind AltGr: one key with a A, one with q Q and @, one with the Russian letter.
  const board = { wide: 6, signs: [0x61, 0x41, 0x61, 0x41, 0, 0, 0x71, 0x51, 0x6ca, 0x6ea, 0x40, 0, 0, 0, 0, 0, 0, 0] }
  assert.deepEqual(strokeFor(board, 8, 0, signOf('a')), { code: 8, isShifted: false, isThird: false })
  assert.deepEqual(strokeFor(board, 8, 0, signOf('Q')), { code: 9, isShifted: true, isThird: false })
  assert.deepEqual(strokeFor(board, 8, 0, signOf('@')), { code: 9, isShifted: false, isThird: true })
  assert.equal(strokeFor(board, 8, 1, signOf('q')), undefined)
  assert.equal(strokeFor(board, 8, 0, signOf('你')), undefined)
  assert.deepEqual(['a', 'ä', '你', '\n', '\t', 'Escape', 'F12', '€'].map(signOf), [0x61, 0xe4, 0x1004f60, 0xff0d, 0xff09, 0xff1b, 0xffc9, 0x10020ac])
})

test('finds the screen and the key to it', () => {
  assert.deepEqual([readDisplay(':1.0'), readDisplay('unix:0'), readDisplay('far:10.0')], [{ host: '', number: '1' }, { host: '', number: '0' }, { host: 'far', number: '10' }])
  assert.throws(() => readDisplay(''), /no screen/)
  const part = (text) => { const bytes = Buffer.from(text); return Buffer.concat([Buffer.from([bytes.length >> 8, bytes.length & 255]), bytes]) }
  const line = (family, address, number, data) => Buffer.concat([Buffer.from([family >> 8, family & 255]), part(address), part(number), part('MIT-MAGIC-COOKIE-1'), part(data)])
  const file = Buffer.concat([line(256, 'other', '0', 'no'), line(256, 'here', '1', 'one'), line(256, 'here', '0', 'zero')])
  assert.deepEqual([readAuthority(file, '0', 'here')?.toString(), readAuthority(file, '1', 'here')?.toString(), readAuthority(Buffer.alloc(0), '0', 'here')], ['zero', 'one', undefined])
})

test('stops writing when another window takes the keyboard in the middle of a text', async () => {
  let [keys, window] = [0, 7]
  const x = {
    minCode: 8, maxCode: 9, keyboard: async () => ({ wide: 2, signs: [0x61, 0x41, 0, 0] }), pointer: async () => ({ x: 0, y: 0, mask: 0 }), sync: async () => undefined, setKey: () => undefined,
    fake: (kind) => { if (kind === 2) { keys += 1; if (keys === 3) window = 8 } }, focused: async () => window,
  }
  const hands = openHands(/** @type {any} */ (x))
  await assert.rejects(hands.type('aaaaaaaa', never), /Another window took the keyboard/)
  assert.equal(keys, 3)
  // The last letter may open one. Then nothing is missing.
  ;[keys, window] = [0, 7]
  await hands.type('aaa', never)
  assert.equal(keys, 3)
})

test('gives a field the keyboard by a click only where nothing else lies over it', async () => {
  const clicks = []
  const desktop = { hasPlaces: true, find: async () => ({ front: undefined }), running: async () => ['An unknown app', 'Notes'], click: async (point) => { clicks.push(point) } }
  // A program that gives no field the keyboard when it is asked.
  const tree = { focus: async () => false, toEnd: async () => undefined, neighbours: async () => [], hasKeyboard: async () => false }
  const hand = openHand(/** @type {any} */ ({ desktop, tree, apps: { listed: async () => ['Mail'] } }))
  const thing = { key: ':1.7/n/1', kind: 'text field', name: 'Title', area: { x: 0, y: 0, width: 10, height: 10 } }
  await assert.rejects(hand.act({ do: 'focus', thing }, never), /doesn't take the keyboard/)
  assert.deepEqual(clicks, [])
  await hand.act({ do: 'focus', thing, point: { x: 5, y: 5 } }, never)
  assert.deepEqual(clicks, [{ x: 5, y: 5 }])
  // One name for all that nobody can tell apart is no name to allow.
  assert.deepEqual(await hand.apps(), ['Notes', 'Mail'])
})

// ── The owner's hands on Wayland ──

const SIZE = ['ia32', 'arm'].includes(process.arch) ? 16 : 24
/** @param {...[number, number, number]} events */
const events = (...events) => Buffer.concat(events.map(([type, code, value]) => { const bytes = Buffer.alloc(SIZE); bytes.writeUInt16LE(type, SIZE - 8); bytes.writeUInt16LE(code, SIZE - 6); bytes.writeInt32LE(value, SIZE - 4); return bytes }))

test('tells a keyboard, a mouse and a pad from a lid and a game controller', { skip: SIZE === 16 }, () => {
  const keyboard = '73ffff 0 0 4c3ffff17aff32d bfd4445600000000 1 1130ffb8b17c007 ffff7bfad951dfff ffbeffdfffefffff fffffffffffffffe'
  assert.deepEqual([keyboard, 'ff0000 0 0 0 0', 'e520 10000 0 0 0 0', '8000 10000000000000 0', '7cdb000000000000 0 0 0 0', '0'].map(isHand), [true, true, true, false, false, false])
})

test('hears moves, presses, the wheel and Escape, but no key that repeats', () => {
  /** @type {any[]} */
  const heard = []
  let clock = 0
  const take = readHand((what) => { heard.push(what) }, () => clock)
  take(events([2, 0, -7], [2, 8, 1], [1, 0x110, 1], [1, 0x110, 0], [1, 1, 1], [1, 1, 2], [1, 1, 0], [1, 30, 1], [0, 0, 0]))
  assert.deepEqual(heard.splice(0), [{ kind: 'move', by: 7 }, { kind: 'press' }, { kind: 'press' }, { kind: 'key', isEscape: true }, { kind: 'key', isEscape: false }])
  // A finger on a pad moves the mouse, and a short touch is a press.
  take(events([1, 0x14a, 1], [3, 0, 500], [3, 0, 560], [1, 0x145, 1]))
  clock = 400
  take(events([1, 0x14a, 0]))
  assert.deepEqual(heard.splice(0), [{ kind: 'move', by: 6 }])
  take(events([1, 0x14a, 1], [3, 0, 100], [1, 0x14a, 0]))
  assert.deepEqual(heard, [{ kind: 'press' }])
})

test('hears the devices themselves, also one that comes later', { skip: isWindows || SIZE === 16 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-devices-'))
  const [devices, about] = [join(folder, 'input'), join(folder, 'class')]
  const plug = (name, keys) => { mkdirSync(join(about, name, 'device/capabilities'), { recursive: true }); writeFileSync(join(about, name, 'device/capabilities/key'), keys); mkdirSync(devices, { recursive: true }); writeFileSync(join(devices, name), '') }
  const all = openDevices({ devices, about })
  assert.equal(await all.canHear(), false)
  plug('event0', '8000 10000000000000 0')
  assert.equal(await all.canHear(), false)
  plug('event1', 'ff0000 0 0 0 0')
  assert.equal(await all.canHear(), true)
  /** @type {any[]} */
  const heard = []
  const stop = await all.listen({ hand: (what) => { heard.push(what) }, deaf: () => undefined })
  const say = (name) => { const file = openSync(join(devices, name), 'a'); writeSync(file, events([1, 0x110, 1])); closeSync(file) }
  say('event1')
  say('event0')
  await pause(60)
  assert.deepEqual(heard.splice(0), [{ kind: 'press' }])
  plug('event7', 'ff0000 0 0 0 0')
  await pause(2200)
  say('event7')
  await pause(60)
  assert.equal(heard.splice(0).length, 1)
  stop()
  say('event1')
  await pause(40)
  assert.deepEqual(heard, [])
  rmSync(folder, { recursive: true, force: true })
})

// ── The programs ──

test('reads the menu of the desktop', () => {
  const text = '[Desktop Entry]\nType=Application\nName=Text Editor\nName[de]=Texteditor\nExec=env A=1 "/opt/My App/edit" --new %U %%x\nStartupWMClass=Edit\n\n[Desktop Action new]\nName=New\nExec=other\n'
  assert.deepEqual(readEntry(text, 'org.example.Edit', { languages: ['de_AT', 'de'] }), { id: 'org.example.Edit', name: 'Texteditor', command: ['env', 'A=1', '/opt/My App/edit', '--new', '%x'], windowClass: 'Edit', isListed: true })
  assert.equal(readEntry(text, 'e')?.name, 'Text Editor')
  assert.equal(readEntry(`${text.replace('Type=Application', 'Type=Link')}`, 'e'), undefined)
  for (const [line, isListed] of /** @type {const} */ ([['NoDisplay=true', false], ['Terminal=true', false], ['OnlyShowIn=KDE;', false], ['OnlyShowIn=GNOME;', true], ['NotShowIn=GNOME;', false]])) assert.equal(readEntry(text.replace('Type=', `${line}\nType=`), 'e', { desktops: ['gnome'] })?.isListed, isListed, line)
  assert.deepEqual(readCommand('sh -c "echo \\"a b\\"" %f'), ['sh', '-c', 'echo "a b"'])
  const entry = (id, name) => ({ id, name, command: ['x'], windowClass: '', isListed: true })
  assert.deepEqual(apart([entry('org.a.Edit', 'Editor'), entry('b', 'Editor'), entry('c', 'Files')]).map(({ name }) => name), ['Editor (Edit)', 'Editor (b)', 'Files'])
})

test('gives a dialog the name of the window that it belongs to, and only within one program', async () => {
  // An office where Writer and Calc are one process, and a dialog of it. The last one only says that it belongs to Writer.
  const all = { 10: { pid: 5, of: 'libreoffice-writer' }, 11: { pid: 5, of: 'libreoffice-calc' }, 12: { pid: 5, of: 'soffice', parent: 10 }, 13: { pid: 6, of: 'stranger', parent: 10 } }
  const area = { x: 0, y: 0, width: 100, height: 100 }
  const x = {
    root: 1,
    inside: async window => ({ parent: 1, children: window === 1 ? [13, 12, 11, 10] : [] }),
    isShown: async () => true, size: async () => ({ area, border: 0, depth: 24 }), corner: async () => ({ x: 0, y: 0 }),
    process: async window => all[window].pid,
    property: async (window, name) => Buffer.from(name === 'WM_CLASS' ? `x\0${all[window].of}\0` : name === 'WM_STATE' ? 'there' : ''),
    numbers: async (window, name) => name === 'WM_TRANSIENT_FOR' && all[window].parent !== undefined ? [all[window].parent] : [],
  }
  const windows = await openWindows(x, { nameOf: async ({ windowClass }) => windowClass.at(-1) }).all()
  assert.deepEqual(windows.map(({ client, app }) => [client, app]), [[13, 'stranger'], [12, 'libreoffice-writer'], [11, 'libreoffice-calc'], [10, 'libreoffice-writer']])
})
