/** What the programs say about themselves over AT-SPI, the way a screen reader hears it. */

import { openBus, variant } from './dbus.js'

/** @typedef {import('../driver.js').Thing} Thing */
/** @typedef {import('../driver.js').Area} Area */
/** @typedef {{ bus: string, path: string }} Ref */
/** @typedef {{ ref: Ref, pid: number, name: string }} Program */
/** @typedef {{ ref: Ref, role: number, name: string, states: number[], faces: string[], area: Area, words: string, children: Node[] }} Node `words` where the name is empty and only the text says it */
/** @typedef {{ things: Thing[], takesSecret: boolean, focus: Ref | undefined }} Page `takesSecret` for what is typed now */

const FACE = 'org.a11y.atspi'
const ROOT = '/org/a11y/atspi/accessible/root'
const REGISTRY = { bus: `${FACE}.Registry`, path: ROOT }
const BUS = /** @type {const} */ (['org.a11y.Bus', '/org/a11y/bus'])
const PROPERTIES = 'org.freedesktop.DBus.Properties'
/** Questions that are open at one time. A program answers them one after the other. */
const AT_ONCE = 64
const ANSWER_MS = 1500
/** More than anybody can see. Then the rest is left out, and nobody claims to know where the keyboard is. */
const MOST_NODES = 4000
const MOST_CHILDREN = 400
/** What a view keeps of a long text. The protocol cuts there too. */
const LETTERS = 2000

/** The numbers of AtspiStateType. */
const STATE = { active: 1, checked: 4, editable: 7, enabled: 8, expandable: 9, expanded: 10, focused: 12, manyLines: 17, pressed: 20, selected: 23, sensitive: 24, showing: 25, manages: 31 }
/** The numbers of AtspiRole. */
const ROLE = { list: 11, frame: 23, password: 40, terminal: 60, text: 61, window: 69 }
/** @type {Record<number, string>} */
const TO_PRESS = { 7: 'checkbox', 8: 'menu item', 11: 'list to choose from', 13: 'icon', 26: 'icon', 32: 'list item', 33: 'menu', 35: 'menu item', 37: 'tab', 43: 'button', 44: 'radio button', 45: 'menu item', 51: 'slider', 56: 'cell', 57: 'column title', 62: 'switch button', 88: 'link', 91: 'list item', 129: 'button', 130: 'switch' }
/** @type {Record<number, string>} */
const TO_FILL = { 40: 'password field', 52: 'number field', 60: 'terminal', 61: 'text field', 77: 'text field', 79: 'text field' }
/** @type {Record<number, string>} */
const TO_READ = { 2: 'message', 27: 'image', 29: 'text', 42: 'progress', 54: 'text', 73: 'text', 81: 'text', 83: 'heading', 101: 'message', 102: 'message', 116: 'text' }
/** Browsers give these no name, only a text. */
const WORDY = new Set([29, 32, 56, 73, 81, 85, 105, 116, 122, 123])
/** These hold others, and the keyboard on one of them is on no field. */
const HOLDERS = new Set([ROLE.frame, 16, 31, 34, 38, 55, 63, 65, 66, ROLE.window, 82, 94, 95, 96, 98])
/** A page or a letter that can be written in is a field as well. */
const PAPERS = new Set([73, 82, 83, 85, 94, 95, 96])
/** These are on when they are checked, or pressed. */
const SWITCHES = new Set([7, 8, 44, 45, 62, 130])
/** Here the first click only chooses, and the thing's own action opens. */
const CHOSEN = new Set([13, 26, 32, 56, 91])
/** One of these may have another one inside that does the work, and both are the same to a person. */
const BUTTONS = new Set([43, 62, 129])
const PRESSES = ['click', 'press', 'push', 'jump', 'toggle', 'check', 'uncheck', 'switch', 'select', 'open', 'activate', 'dodefault', 'do default', 'invoke', 'showmenu', 'expand or contract', 'expand', 'collapse']
/** The name of a field where a password or a code belongs. Better one too many. */
const CODE = /^(?:(?:enter|type|your|the|login|sign-?in|sms|e-?mail|\d-digit) +)*code\W*$/i
const SECRET = /passwor[dt]|pass ?(?:phrase|code)|\b(?:pin|otp|totp|2fa|mfa|cvc|cvv)\b|one.?time|(?:security|verification|confirmation|recovery) (?:code|key)|contrase(?:ñ|n)a|mot de passe|kennwort|senha|пароль|密[码碼]|口令|[验驗][证證][码碼]|パスワード|暗証番号|비밀번호/i
/** What a program in a terminal asks when it wants one. */
const ASKS_SECRET = /(?:passwor[dt]|pass ?(?:phrase|code)|\bpin\b|\botp\b|code|kennwort|密[码碼]|口令|パスワード)[^\n]{0,80}[:：?]\s*$/i
const isSecretName = (/** @type {string} */ name) => SECRET.test(name) || CODE.test(name)
const HIDDEN = /^[•●∙⬤⚫*]+$/
/** Stands in a text for something that is no letter, such as a picture. */
const NO_LETTER = String.fromCodePoint(0xfffc)

/** @param {number[]} states @param {number} which */
const has = (states, which) => ((states[which >> 5] >>> (which & 31)) & 1) === 1
/** @param {Ref} ref */
export const keyOf = ({ bus, path }) => `${bus}${path}`
/** @param {string} key @returns {Ref} */
export const refOf = (key) => { const at = key.indexOf('/'); return { bus: key.slice(0, at), path: key.slice(at) } }
/** What it is when it can be written in, such as also a list to choose from that takes words. @param {{ role: number, states: number[], faces: string[] }} node */
const fieldKind = ({ role, states, faces }) => TO_FILL[role] ?? (has(states, STATE.editable) && faces.includes('Text') && (PAPERS.has(role) || role === ROLE.list) ? 'text field' : undefined)
const flat = (/** @type {string} */ text) => text.replaceAll(NO_LETTER, '').replace(/\s+/g, ' ').trim()

/** Where the bus of the owner's desktop is. */
export const sessionBus = (env = process.env) => env['DBUS_SESSION_BUS_ADDRESS'] || `unix:path=${env['XDG_RUNTIME_DIR'] || `/run/user/${process.getuid?.() ?? 0}`}/bus`

/** @param {import('./dbus.js').Bus} session */
export async function openTree(session) {
  const [address] = await session.call(...BUS, BUS[0], 'GetAddress').catch(() => { throw new Error('Nyx can\'t read what stands in the windows. Install the package at-spi2-core, then sign out and in again.') })
  // Many programs tell nothing before somebody says that it is wanted.
  const [isOn] = await session.call(...BUS, PROPERTIES, 'Get', 'ss', ['org.a11y.Status', 'IsEnabled']).catch(() => [true])
  if (isOn !== true) await session.call(...BUS, PROPERTIES, 'Set', 'ssv', ['org.a11y.Status', 'IsEnabled', variant('b', true)])
  const bus = await openBus(address)

  let open = 0
  /** @type {(() => void)[]} */
  const line = []
  /** @param {Ref} ref @param {string} face @param {string} member @param {string} [sig] @param {unknown[]} [args] @returns {Promise<any>} */
  async function ask(ref, face, member, sig, args, ms = ANSWER_MS) {
    if (open >= AT_ONCE) await new Promise((done) => { line.push(() => { done(undefined) }) })
    open += 1
    try { return (await bus.call(ref.bus, ref.path, `${FACE}.${face}`, member, sig, args, ms))[0] } finally { open -= 1; line.shift()?.() }
  }
  /** @param {Ref} ref @param {string} face @param {string} name */
  const property = async (ref, face, name) => (await bus.call(ref.bus, ref.path, PROPERTIES, 'Get', 'ss', [`${FACE}.${face}`, name], ANSWER_MS))[0]
  /** @param {Ref} ref @returns {Promise<Ref[]>} */
  const childrenOf = async ref => (await ask(ref, 'Accessible', 'GetChildren')).map((/** @type {[string, string]} */ [name, path]) => ({ bus: name, path }))
  /** @param {Ref} ref @returns {Promise<number[]>} */
  const statesOf = ref => ask(ref, 'Accessible', 'GetState')

  /** @type {Map<string, { pid: number, name: string }>} */
  const known = new Map()
  /** The programs that say something about themselves. @returns {Promise<Program[]>} */
  async function programs() {
    const refs = (await childrenOf(REGISTRY)).filter(({ bus: name }) => name !== bus.name)
    for (const name of known.keys()) if (!refs.some(ref => ref.bus === name)) known.delete(name)
    return Promise.all(refs.map(async (ref) => {
      const old = known.get(ref.bus)
      if (old !== undefined) return { ref, ...old }
      const [[pid], name] = await Promise.all([bus.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixProcessID', 's', [ref.bus]).catch(() => [0]), property(ref, 'Accessible', 'Name').catch(() => '')])
      known.set(ref.bus, { pid, name })
      return { ref, pid, name }
    }))
  }

  /** The windows of a program, with the menus and lists that are open. @param {Program} program */
  async function windowsOf({ ref }) {
    const all = await Promise.all((await childrenOf(ref).catch(() => [])).map(async (top) => {
      const [states, role, name] = await Promise.all([statesOf(top).catch(() => [0, 0]), ask(top, 'Accessible', 'GetRole').catch(() => 0), property(top, 'Accessible', 'Name').catch(() => '')])
      return { ref: top, role: Number(role), name: String(name), isActive: has(states, STATE.active), isShowing: has(states, STATE.showing) }
    }))
    return all.filter(({ isShowing, isActive }) => isShowing || isActive)
  }

  /** @param {Ref} ref @param {number} coordinates 0 for the screen, 1 for the window @returns {Promise<Area>} */
  async function areaOf(ref, coordinates) {
    const [x, y, width, height] = await ask(ref, 'Component', 'GetExtents', 'u', [coordinates])
    return { x, y, width, height }
  }

  /** A window with everything in it that can be seen. @param {Ref} top @param {AbortSignal} signal @param {number} coordinates */
  async function read(top, signal, coordinates) {
    let count = 0
    let isWhole = true
    /** @param {Ref} ref @param {boolean} isTop @returns {Promise<Node | undefined>} */
    async function node(ref, isTop) {
      signal.throwIfAborted()
      const states = await statesOf(ref).catch(() => undefined)
      if (states === undefined) { isWhole = false; return undefined }
      if (!isTop && !has(states, STATE.showing)) return undefined
      count += 1
      if (count > MOST_NODES) { isWhole = false; return undefined }
      const [role, name, faces, area, refs] = await Promise.all([
        ask(ref, 'Accessible', 'GetRole').catch(() => 0),
        property(ref, 'Accessible', 'Name').catch(() => ''),
        ask(ref, 'Accessible', 'GetInterfaces').catch(() => []),
        areaOf(ref, coordinates).catch(() => ({ x: 0, y: 0, width: 0, height: 0 })),
        // A table may have a million cells, and asking for all of them would stop the program.
        (has(states, STATE.manages) ? property(ref, 'Accessible', 'ChildCount').catch(() => Infinity) : Promise.resolve(0)).then(many => many > MOST_CHILDREN ? undefined : childrenOf(ref)).catch(() => undefined),
      ])
      if (refs === undefined) isWhole = false
      const isWordy = name === '' && WORDY.has(role) && faces.includes(`${FACE}.Text`) && !has(states, STATE.editable)
      const [words, children] = await Promise.all([isWordy ? textOf(ref).catch(() => '') : '', Promise.all((refs ?? []).slice(0, MOST_CHILDREN).map(child => node(child, false)))])
      return { ref, role, name: String(name), states, faces: faces.map((/** @type {string} */ face) => face.slice(FACE.length + 1)), area, words: flat(words), children: children.filter(child => child !== undefined) }
    }
    return { node: await node(top, true), isWhole }
  }

  /** GTK 4 counts from the window, whatever it is asked. @param {Ref} ref */
  const isNewGtk = async ref => (await ask(ref, 'Accessible', 'GetAttributes').catch(() => ({})))['toolkit'] === 'GTK'

  /** What stands in a field, near the cursor when it is long. @param {Ref} ref */
  async function textOf(ref) {
    const [count, cursor] = await Promise.all([property(ref, 'Text', 'CharacterCount'), property(ref, 'Text', 'CaretOffset').catch(() => 0)])
    const from = Math.floor(Math.max(0, Math.min(cursor - LETTERS * 0.75, count - LETTERS)))
    return String(await ask(ref, 'Text', 'GetText', 'ii', [from, Math.min(count, from + LETTERS)]))
  }
  /** @param {Ref} ref */
  const hasKeyboard = async ref => has(await statesOf(ref).catch(() => [0, 0]), STATE.focused)
  /** Whether it shows dots instead of letters. @param {Ref} ref */
  const isHidden = async ref => HIDDEN.test((await textOf(ref).catch(() => '')).trim())
  /** @param {Ref} ref @param {AbortSignal} signal */
  async function toEnd(ref, signal) {
    const count = await property(ref, 'Text', 'CharacterCount').catch(() => 0)
    signal.throwIfAborted()
    if (count > 0) await ask(ref, 'Text', 'SetCaretOffset', 'i', [count]).catch(() => false)
  }
  /** The words of the label beside it. @param {Ref} ref */
  async function labelOf(ref) {
    const relations = await ask(ref, 'Accessible', 'GetRelationSet').catch(() => [])
    const [, labels = []] = relations.find((/** @type {[number, unknown]} */ [kind]) => kind === 2) ?? []
    const names = await Promise.all(labels.slice(0, 3).map((/** @type {[string, string]} */ [name, path]) => property({ bus: name, path }, 'Accessible', 'Name').catch(() => '')))
    return flat(names.join(' ')) || flat(String(await property(ref, 'Accessible', 'Description').catch(() => '')))
  }

  /**
   * What a person sees in it, in the order of the page.
   * @param {Node} top @param {boolean} isWhole @param {boolean} hasPlaces whether anybody knows where the window is
   * @returns {Promise<Page>}
   */
  async function describe(top, isWhole, hasPlaces) {
    /** @type {{ node: Node, takesSecret: boolean, thing: Thing | undefined } | undefined} */
    let focus
    let hasSecret = false
    /** @type {Thing[]} */
    const things = []
    /** The words inside of something that has no name of its own. @param {Node} node @returns {string[]} */
    const inside = node => node.children.flatMap(child => [...(TO_READ[child.role] === undefined ? [] : [flat(child.name) || child.words]), ...inside(child)]).filter(Boolean)
    /** @param {Node} node @returns {boolean} */
    const hasField = node => fieldKind(node) !== undefined || node.children.some(hasField)
    /** A button beside it that shows the password says what the field is for. @param {Node | undefined} row @param {number} deep @returns {boolean} */
    const hasReveal = (row, deep = 0) => row !== undefined && deep < 4 && row.children.some(child => ([43, 62, 27].includes(child.role) && SECRET.test(child.name)) || (!hasField(child) && hasReveal(child, deep + 1)))
    /** What a button, a switch or a tab says beside its name. @param {Node} node */
    async function stateOf({ ref, role, states, faces }) {
      const words = []
      if (SWITCHES.has(role)) words.push(has(states, STATE.checked) || has(states, STATE.pressed) ? 'on' : 'off')
      else if (has(states, STATE.selected)) words.push('selected')
      if (has(states, STATE.expandable)) words.push(has(states, STATE.expanded) ? 'open' : 'closed')
      if (faces.includes('Value') && (role === 51 || role === 42)) words.push(String(await property(ref, 'Value', 'CurrentValue').then(number => Math.round(number * 100) / 100).catch(() => '')))
      if (TO_PRESS[role] !== undefined && !has(states, STATE.sensitive) && !has(states, STATE.enabled)) words.push('greyed out')
      return words.filter(Boolean).join(', ')
    }
    /** @param {Node} node @param {{ said: string, isSecret: boolean, field: Thing | undefined, rows: Node[], button: string | undefined }} above */
    async function walk(node, above) {
      const { ref, role, states, faces } = node
      const isPaper = PAPERS.has(role) && has(states, STATE.editable)
      const fills = fieldKind(node)
      const kind = fills ?? TO_PRESS[role] ?? TO_READ[role] ?? (node.words === '' ? undefined : 'text')
      let { said, isSecret, field } = above
      const at = things.length
      const area = hasPlaces && node.area.width > 0 && node.area.height > 0 ? node.area : undefined
      // A field often has another one inside, and both are the same to a person.
      if (fills !== undefined && field === undefined) {
        const name = flat(node.name) || await labelOf(ref)
        const label = name === '' && things.at(-1)?.kind === 'text' ? things.at(-1)?.name ?? '' : name
        isSecret ||= role === ROLE.password || isSecretName(label) || above.rows.some(row => hasReveal(row))
        // GTK 4 gives away what an old kind of field hides, and doesn't say that it hides it. So without any name nobody can tell.
        isSecret ||= label === '' && role === ROLE.text && !has(states, STATE.manyLines) && await isNewGtk(ref)
        let value = !isSecret && faces.includes('Text') ? await textOf(ref).catch(() => '') : ''
        isSecret ||= HIDDEN.test(value.trim()) || (role === ROLE.terminal && ASKS_SECRET.test(value.trimEnd()))
        if (isSecret) hasSecret = true
        // The empty lines below are no text.
        if (role === ROLE.terminal) value = value.trimEnd()
        field = { key: keyOf(ref), kind: fills, name, ...(isSecret ? { takesSecret: true } : { value }), ...(area === undefined ? {} : { area }) }
        things.push(field)
        said = name
      } else if (fills === undefined && kind !== undefined && !(BUTTONS.has(role) && flat(node.name) === above.button) && !(CHOSEN.has(role) && hasField(node))) {
        const isRead = TO_PRESS[role] === undefined
        const name = flat(node.name) || node.words || (isRead ? '' : inside(node).slice(0, 4).join(', ') || await labelOf(ref))
        const value = await stateOf(node)
        // What stands on a button is not said a second time.
        if (!isRead || (name !== '' && !said.includes(name) && things.at(-1)?.name !== name)) things.push({ key: keyOf(ref), kind, name, ...(value === '' ? {} : { value }), ...(area === undefined ? {} : { area }) })
        if (!isRead) said = name
      }
      if (has(states, STATE.focused)) focus = { node, takesSecret: isSecret, thing: field ?? things.slice(at)[0] }
      // One after the other, because the order of the page counts.
      for (const child of node.children) await walk(child, { said, isSecret, field, rows: [node, ...above.rows].slice(0, 2), button: TO_PRESS[role] === undefined ? above.button : flat(node.name) })
      // The words of a letter stand in its text already.
      if (isPaper && field?.key === keyOf(ref) && field.value) things.splice(at + 1, Infinity, ...things.slice(at + 1).filter(({ kind: part }) => !Object.values(TO_READ).includes(part)))
    }
    await walk(top, { said: '', isSecret: false, field: undefined, rows: [], button: undefined })
    if (focus?.thing !== undefined) focus.thing.hasKeyboard = true
    const isKnown = focus === undefined ? isWhole && !hasSecret && top.children.length > 0 : focus.thing !== undefined || HOLDERS.has(focus.node.role) || focus.node.children.length > 0
    return { things, takesSecret: focus?.takesSecret === true || !isKnown, focus: focus?.node.ref }
  }

  return {
    programs, windowsOf, read, describe, textOf, isNewGtk,
    get isOpen() { return bus.isOpen },
    close: () => { bus.close() },
    hasKeyboard,
    /** @param {Ref} ref @returns {Promise<number>} */
    lettersIn: ref => property(ref, 'Text', 'CharacterCount').catch(() => 0),
    /** Whether it still has the keyboard, and shows what is written. In a terminal the next line may ask for a password. @param {Ref} ref */
    async isStillPlain(ref) {
      const [isThere, role] = await Promise.all([hasKeyboard(ref), ask(ref, 'Accessible', 'GetRole').catch(() => ROLE.terminal)])
      return isThere && role !== ROLE.terminal && !await isHidden(ref)
    },
    isHidden,
    /** @param {Ref} ref */
    isField: async ref => TO_FILL[await ask(ref, 'Accessible', 'GetRole')] !== undefined,
    /** Do to it what a click does, when it offers that. @param {Ref} ref @param {boolean} isOnlyWay @param {AbortSignal} signal */
    async press(ref, isOnlyWay, signal) {
      const role = await ask(ref, 'Accessible', 'GetRole')
      if (TO_FILL[role] !== undefined || (CHOSEN.has(role) && !isOnlyWay)) return false
      // A list or a button may leave it to the button inside.
      for (const one of [ref, ...(role === ROLE.list || BUTTONS.has(role) ? (await childrenOf(ref)).slice(0, 1) : [])]) {
        const actions = (await ask(one, 'Action', 'GetActions').catch(() => [])).map((/** @type {string[]} */ [name]) => String(name).toLowerCase())
        const name = PRESSES.find(word => actions.includes(word))
        // A program that opens a window right away may answer only when that is closed. So no answer means that it was sent.
        signal.throwIfAborted()
        if (name !== undefined) return ask(one, 'Action', 'DoAction', 'i', [actions.indexOf(name)]).catch(error => error.code === undefined)
      }
      return false
    },
    /** Give it the keyboard. GTK 4 doesn't do that for others. @param {Ref} ref @param {AbortSignal} signal */
    async focus(ref, signal) {
      signal.throwIfAborted()
      // Some programs do it and say no.
      return await ask(ref, 'Component', 'GrabFocus').catch(() => false) === true || hasKeyboard(ref)
    },
    toEnd,
    /** Those in the same list, in their order. @param {Ref} ref @returns {Promise<Ref[]>} */
    async neighbours(ref) {
      if (!CHOSEN.has(await ask(ref, 'Accessible', 'GetRole'))) return []
      const [bus_, path] = await property(ref, 'Accessible', 'Parent')
      return childrenOf({ bus: bus_, path }).catch(() => [])
    },
    /** Whether Tab writes something there, instead of going on. @param {Ref} ref */
    async takesTab(ref) {
      const [states, role] = await Promise.all([statesOf(ref), ask(ref, 'Accessible', 'GetRole')])
      return role === ROLE.terminal || (has(states, STATE.manyLines) && has(states, STATE.editable))
    },
    /** @param {Ref} ref */
    isInList: async ref => CHOSEN.has(await ask(ref, 'Accessible', 'GetRole')),
    /** Write at the cursor, over what is marked. @param {Ref} ref @param {string} text @param {AbortSignal} signal */
    async insert(ref, text, signal) {
      const marked = await ask(ref, 'Text', 'GetNSelections').catch(() => 0)
      let at = await property(ref, 'Text', 'CaretOffset')
      if (marked > 0) {
        const [from, to] = await bus.call(ref.bus, ref.path, `${FACE}.Text`, 'GetSelection', 'i', [0])
        signal.throwIfAborted()
        if (to > from) { await ask(ref, 'EditableText', 'DeleteText', 'ii', [from, to]); at = from }
      }
      signal.throwIfAborted()
      const isIn = await ask(ref, 'EditableText', 'InsertText', 'isi', [at, text, Buffer.byteLength(text)])
      if (isIn === true) await ask(ref, 'Text', 'SetCaretOffset', 'i', [at + [...text].length]).catch(() => false)
      return isIn === true
    },
    /** @param {Ref} ref */
    canInsert: async ref => (await ask(ref, 'Accessible', 'GetInterfaces').catch(() => [])).includes(`${FACE}.EditableText`),
  }
}
/** @typedef {Awaited<ReturnType<typeof openTree>>} Tree */
