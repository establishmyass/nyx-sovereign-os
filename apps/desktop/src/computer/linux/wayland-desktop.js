/**
 * GNOME on Wayland. It tells no program where windows are, so she goes by what the programs say about themselves, and
 * there are no pictures and no places. Keys go through the door of the desktop, which the owner opens.
 */

import { setTimeout as wait } from 'node:timers/promises'
import { openDevices } from './devices.js'
import { openPortal } from './portal.js'
import { HELD_SIGNS, signOf } from './signs.js'

/** @typedef {import('./tree.js').Node} Node */
/** @typedef {import('./tree.js').Program} Program */
/** @typedef {import('./tree.js').Ref} Ref */
/** @typedef {import('./desktop.js').Front} Front */

const SHELL = 'gnome-shell'
const UNKNOWN = 'An app that can\'t be read'
const BUTTON = 43
/** Menus and lists that are open beside the window. */
const OPEN = new Set([33, 41, 69])
const RAISE_MS = 2000
/** So long the owner may take for the question of the desktop, when she wants to begin and it still stands there. */
const ANSWER_MS = 40_000
const MOST_PAGES = 10
const KEY_MS = 300

const ASKED = 'Your desktop asks whether Nyx may use the keyboard. Turn on "Allow Remote Interaction" there and choose "Share".'
const HEAR = 'Nyx has to notice your mouse and keyboard, so that you can take over at any moment. On Wayland only members of the group "input" can do that, and then every program of yours can. Type this in a terminal, then sign out and in again: sudo usermod -aG input $USER'
const OTHER = 'On Wayland she can only use GNOME so far. On another desktop, choose its X11 session when you sign in.'

/**
 * @param {{ session: import('./dbus.js').Bus, tree: import('./tree.js').Tree, apps: import('./apps.js').Apps, env: NodeJS.ProcessEnv }} parts
 * @returns {Promise<import('./desktop.js').Desktop>}
 */
export async function openWaylandDesktop({ session, tree, apps, env }) {
  const isGnome = (env['XDG_CURRENT_DESKTOP'] ?? '').toUpperCase().split(':').includes('GNOME')
  const portal = openPortal(session, env)
  const devices = openDevices()
  /** @type {import('./portal.js').Door | undefined} */
  let door
  /** The first question to the owner, and what came of it. @type {{ done: Promise<void>, problem: string } | undefined} */
  let question
  let isOpen = true
  /** Keys that she holds. @type {Set<number>} */
  const held = new Set()

  /** Ask once, and not again before the switch is turned off and on. */
  function askOwner() {
    if (question !== undefined) return question
    const mine = { done: Promise.resolve(), problem: ASKED }
    mine.done = portal.open(() => undefined).then((opened) => { mine.problem = ''; opened.close() }, (error) => { mine.problem = `${error.message} To be asked again, turn the switch off and on.` })
    question = mine
    return mine
  }

  /** @param {number} sign @param {boolean} isDown */
  async function send(sign, isDown) {
    if (door === undefined) throw new Error('Your desktop closed the way to the keyboard.')
    if (isDown) held.add(sign)
    await door.press(sign, isDown)
    if (!isDown) held.delete(sign)
  }
  /** @param {number[]} signs @param {AbortSignal} signal */
  async function strike(signs, signal) {
    signal.throwIfAborted()
    for (const sign of signs) await send(sign, true)
    for (const sign of signs.toReversed()) await send(sign, false)
  }

  /** @returns {Promise<{ program: Program, windows: Awaited<ReturnType<typeof tree.windowsOf>> }[]>} */
  const all = async () => Promise.all((await tree.programs()).map(async program => ({ program, windows: await tree.windowsOf(program) })))
  const nameOf = (/** @type {Program} */ { pid, name }) => apps.nameOf({ pid, said: name })
  /** The shell has the keys itself, for its overview, a menu or a question. @param {Awaited<ReturnType<typeof all>>} programs */
  const shellOf = programs => programs.find(({ program }) => program.name === SHELL)

  /** @returns {Promise<Front | undefined>} */
  async function front() {
    const programs = await all()
    const shell = shellOf(programs)
    // Without the shell nobody can say whether it has the keys.
    if (shell === undefined || shell.windows.some(({ isActive }) => isActive)) return undefined
    const active = programs.flatMap(({ program, windows }) => windows.filter(({ isActive }) => isActive).map(window => ({ program, window, windows })))
    const [first] = active
    // Some programs say nothing about themselves, and two in front at once can't be.
    if (first === undefined || active.length > 1) return { app: UNKNOWN, title: '', tops: async () => [], read: async () => ({ node: undefined, isWhole: false }) }
    return {
      app: await nameOf(first.program), title: first.window.name,
      tops: async () => [...first.windows.filter(one => one !== first.window && OPEN.has(one.role)), first.window].map(({ ref }) => ref),
      read: (top, signal) => tree.read(top, signal, 1),
    }
  }

  /** The icon of an app in the row at the bottom, where every running app has one. @param {string} app @param {AbortSignal} signal */
  async function iconOf(app, signal) {
    const shell = shellOf(await all())
    const [stage] = shell?.windows ?? []
    if (stage === undefined || !stage.isActive) return undefined
    const { node } = await tree.read(stage.ref, signal, 0)
    /** @param {Node} at @returns {Node | undefined} */
    const find = at => at.role === BUTTON && at.name === app ? at : at.children.map(find).find(found => found !== undefined)
    return node === undefined ? undefined : find(node)?.ref
  }

  return {
    hasPlaces: false,
    get isOpen() { return isOpen },
    async missing() {
      if (!isGnome || !await portal.exists()) return OTHER
      if (!await devices.canHear()) return HEAR
      return question === undefined && await portal.wasAllowed() ? '' : askOwner().problem
    },
    async listen(ears) {
      if (question !== undefined) await Promise.race([question.done, wait(ANSWER_MS, undefined, { ref: false })])
      let isOver = false
      const stop = await devices.listen(ears)
      try {
        const opened = await portal.open(() => { door = undefined; if (!isOver) ears.deaf('You closed the way to the keyboard in your desktop.') })
        door = opened
        return () => { isOver = true; stop(); held.clear(); opened.close(); if (door === opened) door = undefined }
      } catch (error) { stop(); throw error }
    },
    find: async () => ({ front: await front() }),
    running: async () => (await Promise.all((await all()).filter(({ program, windows }) => program.name !== SHELL && windows.length > 0).map(({ program }) => nameOf(program)))),
    // GNOME lets no program bring another one to the front. Its own overview does, and it takes keys.
    async raise(app, signal) {
      if ((await front())?.app === app) return true
      const names = await Promise.all((await all()).filter(({ windows }) => windows.length > 0).map(({ program }) => nameOf(program)))
      if (!names.includes(app)) return false
      let icon = await iconOf(app, signal)
      const isNew = icon === undefined
      if (isNew) await strike([HELD_SIGNS.Meta], signal)
      for (const end = Date.now() + RAISE_MS; icon === undefined && Date.now() < end;) { await wait(120, undefined, { signal }); icon = await iconOf(app, signal) }
      // The keys go to the icon only once it has the keyboard.
      if (icon === undefined || !await tree.focus(icon, signal) || !await tree.hasKeyboard(icon)) {
        if (isNew) await strike([HELD_SIGNS.Meta], signal)
        throw new Error(`${app} can't be brought to the front.`)
      }
      await strike([signOf('Enter')], signal)
      for (const end = Date.now() + RAISE_MS; Date.now() < end; await wait(100, undefined, { signal })) if ((await front())?.app === app) break
      return true
    },
    async type(text, field, signal) {
      const canInsert = field !== undefined && await tree.canInsert(field)
      for (const part of text.replace(/\r\n?/g, '\n').split(/(\n|\t)/)) {
        if (part === '') continue
        // GNOME drops a letter that the keyboard doesn't have, and says nothing. A field takes any.
        if (part !== '\n' && part !== '\t' && canInsert && field !== undefined && await tree.insert(field, part, signal)) continue
        const before = canInsert && field !== undefined ? await tree.lettersIn(field) : 0
        for (const letter of part) await strike([signOf(letter)], signal)
        // A key takes another way than a text that is put in, so wait until it is there.
        for (const end = Date.now() + KEY_MS; canInsert && field !== undefined && Date.now() < end && await tree.lettersIn(field) === before;) await wait(15, undefined, { signal })
      }
    },
    keys: ({ held: others, key }, signal) => strike([...others.map(name => HELD_SIGNS[name]), signOf(others.length > 0 && key.length === 1 ? key.toLowerCase() : key)], signal),
    async scroll(by, _at, signal) {
      for (let i = 0; i < Math.min(MOST_PAGES, Math.max(1, Math.round(Math.abs(by)))); i += 1) await strike([signOf(by < 0 ? 'PageUp' : 'PageDown')], signal)
    },
    async letGo() { for (const sign of held) await send(sign, false).catch(() => undefined) },
    async close() { isOpen = false; door?.close(); door = undefined },
  }
}
