/** What a driver for Linux does the same on X11 and on Wayland: read the window in front, and do a step in it. */

import { setTimeout as wait } from 'node:timers/promises'
import { UNKNOWN } from './apps.js'
import { keyOf, refOf } from './tree.js'

/** @typedef {import('../driver.js').Driver} Driver */
/** @typedef {import('../driver.js').Thing} Thing */
/** @typedef {import('../driver.js').Point} Point */
/** @typedef {import('./tree.js').Ref} Ref */
/** @typedef {import('./tree.js').Tree} Tree */
/** @typedef {import('./tree.js').Page} Page */
/** @typedef {import('./apps.js').Apps} Apps */

/**
 * @typedef {object} Front the window that gets the keys
 * @property {string} app
 * @property {string} title
 * @property {() => Promise<Ref[]>} tops what its program says about it, with the menus that are open first
 * @property {(top: Ref, signal: AbortSignal) => Promise<{ node: import('./tree.js').Node | undefined, isWhole: boolean }>} read
 */
/**
 * @typedef {object} Desktop
 * @property {boolean} hasPlaces whether anybody can say where a window is
 * @property {boolean} isOpen
 * @property {() => Promise<string>} missing
 * @property {Driver['listen']} listen
 * @property {(allowed?: readonly string[]) => Promise<{ front: Front | undefined, windows?: import('../driver.js').View['windows'] }>} find
 * @property {() => Promise<string[]>} running
 * @property {(app: string, signal: AbortSignal) => Promise<boolean>} raise whether it had a window that could come to the front
 * @property {NonNullable<Driver['shoot']>} [shoot]
 * @property {(point: Point, button: number, times: number, signal: AbortSignal) => Promise<void>} [click]
 * @property {(from: Point, to: Point, signal: AbortSignal) => Promise<void>} [drag]
 * @property {(by: number, at: { area?: import('../driver.js').Area, point?: Point }, signal: AbortSignal) => Promise<void>} scroll
 * @property {(text: string, field: Ref | undefined, signal: AbortSignal) => Promise<void>} type
 * @property {(press: import('../keys.js').Press, signal: AbortSignal) => Promise<void>} keys
 * @property {() => Promise<void>} letGo
 * @property {() => Promise<void>} close
 */

const NOBODY = 'The desktop itself'
const HIDES = 'This field hides what is written in it, so a password or a code may belong there. Only the owner writes it. One letter may stand in it now.'
const TO_START_MS = 12_000
const TO_REACH_MS = 10_000
/** So long a program may take to give the keyboard to the next thing. */
const TO_MOVE_MS = 30
/** So long it is known where the keyboard is, without reading the whole window again. */
const FRESH_MS = 4000

/** @param {{ desktop: Desktop, tree: Tree, apps: Apps }} parts @returns {Pick<Driver, 'apps' | 'look' | 'front' | 'act'>} */
export function openHand({ desktop, tree, apps }) {
  /** @type {{ app: string, title: string, focus: Ref, takesSecret: boolean, at: number } | undefined} */
  let last

  /** @param {Front} front @param {AbortSignal} signal @returns {Promise<Page>} */
  async function pageOf(front, signal) {
    /** @type {Page[]} */
    const pages = []
    for (const top of await front.tops()) {
      const { node, isWhole } = await front.read(top, signal)
      if (node !== undefined) pages.push(await tree.describe(node, isWhole, desktop.hasPlaces))
    }
    const page = pages.find(({ focus }) => focus !== undefined)
    // A program that says nothing about itself may ask for a password at any time.
    const takesSecret = page?.takesSecret ?? (pages.length === 0 || pages.some(one => one.takesSecret))
    last = page?.focus === undefined ? undefined : { app: front.app, title: front.title, focus: page.focus, takesSecret, at: Date.now() }
    return { things: pages.flatMap(({ things }) => things), takesSecret, focus: page?.focus }
  }

  /** @param {string} text @param {AbortSignal} signal */
  async function type(text, signal) {
    const field = last?.focus
    const [first = ''] = text
    // Some programs say only by dots that a field is for a password. So the first letter goes alone.
    if (field !== undefined && text.length > first.length && (await tree.textOf(field).catch(() => ' ')) === '') {
      await desktop.type(first, field, signal)
      await wait(80)
      signal.throwIfAborted()
      if (await tree.isHidden(field)) throw new Error(HIDES)
      await desktop.type(text.slice(first.length), field, signal)
    } else {
      await desktop.type(text, field, signal)
    }
  }

  /** Go there with the keys, the way people do without a mouse. @param {Ref} ref @param {AbortSignal} signal */
  async function reach(ref, signal) {
    const app = (await desktop.find()).front?.app
    const list = await tree.neighbours(ref)
    const place = list.findIndex(one => keyOf(one) === keyOf(ref))
    const seen = new Set()
    for (const end = Date.now() + TO_REACH_MS; Date.now() < end;) {
      if (await tree.hasKeyboard(ref)) return true
      const { front } = await desktop.find()
      if (front === undefined || front.app !== app) return false
      const { focus } = await pageOf(front, signal)
      const key = focus === undefined ? '' : keyOf(focus)
      const near = list.findIndex(one => keyOf(one) === key)
      // Once around, and it wasn't there.
      if (seen.has(key)) return false
      seen.add(key)
      if (near >= 0) await desktop.keys({ held: [], key: near < place ? 'ArrowDown' : 'ArrowUp' }, signal)
      else await desktop.keys({ held: focus !== undefined && await tree.takesTab(focus) ? ['Control'] : [], key: 'Tab' }, signal)
      await wait(TO_MOVE_MS, undefined, { signal })
    }
    return false
  }

  /** @param {{ thing?: Thing, point?: Point, button: 'left' | 'right', times: 1 | 2 }} step @param {AbortSignal} signal */
  async function press({ thing, point, button, times }, signal) {
    const ref = thing === undefined ? undefined : refOf(thing.key)
    const isPlain = button === 'left' && times === 1
    if (ref !== undefined && isPlain && await tree.press(ref, point === undefined, signal)) return
    if (point !== undefined && desktop.click !== undefined) { await desktop.click(point, button === 'left' ? 1 : 3, times, signal); return }
    if (ref !== undefined && isPlain && !desktop.hasPlaces && (await tree.focus(ref, signal) || await reach(ref, signal))) {
      // A click on a field only gives it the keyboard. The rest is pressed from there.
      if (!await tree.isField(ref)) await desktop.keys({ held: [], key: await tree.isInList(ref) ? 'Enter' : 'Space' }, signal)
      return
    }
    throw new Error(desktop.hasPlaces ? 'Something else lies over it, and it can\'t be pressed in another way.' : 'It can\'t be pressed without the mouse, and this desktop tells no program where things are on the screen. Try the keys.')
  }

  /** @param {string} app @param {AbortSignal} signal */
  async function open(app, signal) {
    if (await desktop.raise(app, signal)) return
    signal.throwIfAborted()
    await apps.start(app)
    for (const end = Date.now() + TO_START_MS; Date.now() < end;) {
      await wait(250, undefined, { signal })
      if ((await desktop.find()).front?.app === app) return
      // It is there, but the desktop didn't bring it to the front.
      if ((await desktop.running()).includes(app)) { await wait(400, undefined, { signal }); await desktop.raise(app, signal); return }
    }
  }

  return {
    // What nobody can name can't be allowed either. Otherwise one yes would count for all of them.
    apps: async () => [...new Set([...await desktop.running(), ...await apps.listed()])].filter(name => name !== UNKNOWN),
    async look(allowed, signal) {
      const { front, windows } = await desktop.find(allowed)
      const rest = windows === undefined ? {} : { windows }
      if (front === undefined || !allowed.includes(front.app)) return { app: front?.app ?? NOBODY, title: '', things: [], ...rest }
      const { things } = await pageOf(front, signal)
      return { app: front.app, title: front.title, things, ...rest }
    },
    async front(signal) {
      const { front } = await desktop.find()
      if (front === undefined) return { app: NOBODY, takesSecret: true }
      const known = last
      if (known !== undefined && known.app === front.app && known.title === front.title && Date.now() - known.at < FRESH_MS && await tree.isStillPlain(known.focus)) return { app: front.app, takesSecret: known.takesSecret }
      return { app: front.app, takesSecret: (await pageOf(front, signal)).takesSecret }
    },
    async act(step, signal) {
      signal.throwIfAborted()
      switch (step.do) {
        case 'press': await press(step, signal); break
        case 'focus': {
          const ref = refOf(step.thing.key)
          if (!await tree.focus(ref, signal)) {
            if (step.point !== undefined && desktop.click !== undefined) await desktop.click(step.point, 1, 1, signal)
            else if (!await reach(ref, signal)) throw new Error('This field doesn\'t take the keyboard.')
          }
          await tree.toEnd(ref, signal)
          break
        }
        case 'type': await type(step.text, signal); break
        case 'keys': await desktop.keys(step, signal); break
        case 'scroll': await desktop.scroll(step.by, { ...(step.thing?.area === undefined ? {} : { area: step.thing.area }), ...(step.point === undefined ? {} : { point: step.point }) }, signal); break
        case 'drag':
          if (desktop.drag === undefined) throw new Error('Nothing can be dragged here, because this desktop tells no program where things are on the screen.')
          await desktop.drag(step.from, step.to, signal)
          break
        default: await open(step.app, signal)
      }
    },
  }
}
