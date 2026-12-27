/** A desktop on X11: every window has its place, so she can also press a point and get a picture. */

import { overlap } from '../picture.js'
import { openHands } from './hands.js'
import { openWindows } from './windows.js'
import { openX } from './x11.js'

/** @typedef {import('../driver.js').Area} Area */
/** @typedef {import('./tree.js').Node} Node */
/** @typedef {import('./windows.js').Window} Window */
/** @typedef {import('./desktop.js').Front} Front */

/** Lists and menus that are open are windows of their own. */
const OPEN = new Set([11, 31, 33, 41, 64, 69, 98])
const WHEEL = { up: 4, down: 5 }
/** What one step of the wheel moves, in most programs. */
const WHEEL_POINTS = 100
const MOST_WHEEL = 40
const RAISE_MS = 1500

/** @param {Area} area @returns {Area} */
const whole = ({ x, y, width, height }) => ({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) })
/** Places as the owner sees them, when the program counts in bigger points than the screen. @param {number} real @param {number} said */
const scaleOf = (real, said) => said <= 0 ? 1 : Math.max(1, Math.round(real / said * 4) / 4)

/** Turn what GTK 4 says into places on the screen. Its window and each open list count from another corner. @param {Node} node @param {Window} window @param {Window[]} lists */
export function settle(node, window, lists) {
  const scale = scaleOf(window.inner.width, node.area.width)
  /** What fills the window is in its middle. @param {Node} from @param {Area} area */
  function shiftOf({ area: own, children }, area) {
    const parts = children.map(child => child.area).filter(({ width, height }) => width > 1 && height > 1)
    if (parts.length === 0) return { x: area.x - own.x * scale, y: area.y - own.y * scale }
    const [left, top] = [Math.min(...parts.map(({ x }) => x)), Math.min(...parts.map(({ y }) => y))]
    const [right, bottom] = [Math.max(...parts.map(({ x, width }) => x + width)), Math.max(...parts.map(({ y, height }) => y + height))]
    return { x: area.x + (area.width - (right - left) * scale) / 2 - left * scale, y: area.y + (area.height - (bottom - top) * scale) / 2 - top * scale }
  }
  /** @param {Node} at @param {{ x: number, y: number }} shift @returns {Node} */
  function move(at, shift) {
    const list = OPEN.has(at.role) ? lists.find(({ whole: { width, height } }) => Math.abs(width - at.area.width * scale) <= 2 && Math.abs(height - at.area.height * scale) <= 2) : undefined
    const mine = list === undefined ? shift : shiftOf(at, list.area)
    const { x, y, width, height } = at.area
    return { ...at, area: list?.area ?? whole({ x: x * scale + mine.x, y: y * scale + mine.y, width: width * scale, height: height * scale }), children: at.children.map(child => move(child, mine)) }
  }
  const shift = shiftOf(node, window.area)
  return { ...node, area: window.area, children: node.children.map(child => move(child, shift)) }
}

/** @param {{ display: string, tree: import('./tree.js').Tree, apps: import('./apps.js').Apps }} parts @returns {Promise<import('./desktop.js').Desktop>} */
export async function openX11Desktop({ display, tree, apps }) {
  const x = await openX(display)
  const windows = openWindows(x, apps)
  const hands = openHands(x)
  /** @type {readonly string[]} */
  let allowed = []

  /** @returns {Promise<{ all: Window[], window: Window | undefined, front: Front | undefined }>} */
  async function find() {
    const all = await windows.all()
    const window = await windows.front(all)
    if (window === undefined) return { all, window, front: undefined }
    return {
      all, window,
      front: {
        app: window.app, title: window.title,
        async tops() {
          const programs = await tree.programs()
          const names = await Promise.all(programs.map(({ pid, name }) => apps.nameOf({ pid, said: name })))
          const own = programs.filter(({ pid }) => pid === window.pid)
          const tops = (await Promise.all((own.length > 0 ? own : programs.filter((_, i) => names[i] === window.app)).map(program => tree.windowsOf(program)))).flat()
          const named = tops.filter(({ name, role }) => name === window.title && !OPEN.has(role))
          const main = named.find(({ isActive }) => isActive) ?? tops.find(({ isActive }) => isActive) ?? named[0]
          return main === undefined ? [] : [...tops.filter(top => top !== main && !top.isActive && OPEN.has(top.role)), main].map(({ ref }) => ref)
        },
        async read(top, signal) {
          const isNew = await tree.isNewGtk(top)
          const { node, isWhole } = await tree.read(top, signal, isNew ? 1 : 0)
          if (node === undefined) return { node, isWhole }
          if (isNew) return { node: settle(node, window, all.filter(({ pid, isManaged }) => pid === window.pid && !isManaged)), isWhole }
          const scale = scaleOf(window.whole.width, node.area.width)
          /** @param {Node} at @returns {Node} */
          const grow = at => ({ ...at, area: whole({ x: at.area.x * scale, y: at.area.y * scale, width: at.area.width * scale, height: at.area.height * scale }), children: at.children.map(grow) })
          return { node: scale === 1 || OPEN.has(node.role) ? node : grow(node), isWhole }
        },
      },
    }
  }

  return {
    hasPlaces: true,
    get isOpen() { return x.isOpen },
    async missing() {
      if (!x.canSend || !x.canHear) return 'The screen of this computer lets no program use mouse and keyboard. Start your X server with its XTEST and XInput 2 extensions.'
      return (await x.numbers(x.root, '_NET_SUPPORTING_WM_CHECK')).length === 0 ? 'She needs a desktop with a window manager, and none runs here.' : ''
    },
    listen: ears => hands.listen(ears),
    async find(apps_) {
      if (apps_ !== undefined) allowed = apps_
      const { all, front } = await find()
      return { front, windows: all.map(({ app, area, isOverlay }) => ({ app, area, ...(isOverlay ? { isOverlay } : {}) })) }
    },
    running: async () => (await windows.all()).filter(({ isManaged, isOverlay }) => isManaged && !isOverlay).map(({ app }) => app),
    async raise(app) {
      const window = (await windows.all()).find(one => one.app === app && one.isManaged) ?? await hidden(app)
      if (window === undefined) return false
      await windows.raise(window)
      for (const end = Date.now() + RAISE_MS; Date.now() < end; await new Promise((done) => { setTimeout(done, 60) })) if ((await find()).window?.app === app) break
      return true
    },
    shoot: signal => windows.shoot(allowed, signal),
    click: (point, button, times, signal) => hands.click(point, button, times, signal),
    async scroll(by, at, signal) {
      const { all, window } = await find()
      const area = at.area ?? window?.area
      const point = at.point ?? (area === undefined ? undefined : { x: Math.round(area.x + area.width / 2), y: Math.round(area.y + area.height / 2) })
      if (point === undefined) throw new Error('There is nothing to scroll.')
      // The wheel turns whatever lies on top there.
      const top = all.find(one => !one.isOverlay && overlap(one.area, { ...point, width: 1, height: 1 }) !== undefined)
      if (top?.app !== window?.app) throw new Error('Something else lies over it. Move that away first.')
      const height = Math.min(area?.height ?? 600, window?.area.height ?? 600)
      await hands.roll(point, by < 0 ? WHEEL.up : WHEEL.down, Math.min(MOST_WHEEL, Math.max(1, Math.round(Math.abs(by) * height / WHEEL_POINTS))), signal)
    },
    drag: (from, to, signal) => hands.drag(from, to, signal),
    type: (text, _field, signal) => hands.type(text, signal),
    keys: (press, signal) => hands.press(press, signal),
    letGo: () => hands.letGo(),
    async close() { x.close() },
  }

  /** A window that is minimized or on another workspace. @param {string} app */
  async function hidden(app) {
    for (const client of (await x.numbers(x.root, '_NET_CLIENT_LIST')).toReversed()) {
      const windowClass = (await x.property(client, 'WM_CLASS')).toString().split('\0').filter(Boolean)
      if (await apps.nameOf({ pid: await x.process(client), windowClass }) === app) return { client }
    }
    return undefined
  }
}
