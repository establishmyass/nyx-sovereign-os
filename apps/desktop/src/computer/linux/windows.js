/** The windows on an X11 screen, which one gets the keys, and what the allowed ones show. */

import { OVERLAY_TITLE } from '../driver.js'
import { overlap } from '../picture.js'

/** @typedef {import('../driver.js').Area} Area */
/** @typedef {{ frame: number, client: number, pid: number, app: string, title: string, isOverlay: boolean, isManaged: boolean, area: Area, whole: Area, inner: Area }} Window `area` without its shadow, `whole` with it, `inner` without what the window manager adds */

/** @param {Area} area @param {number[]} sides left, right, top, bottom */
const without = ({ x, y, width, height }, [left = 0, right = 0, top = 0, bottom = 0]) => ({ x: x + left, y: y + top, width: Math.max(1, width - left - right), height: Math.max(1, height - top - bottom) })
/** @param {Area} outer @param {Area} inner */
const holds = (outer, inner) => overlap(outer, inner)?.width === inner.width && overlap(outer, inner)?.height === inner.height

/** The screen has blue first, and a picture red. It changes these very bytes. @param {Buffer} pixels */
export function redFirst(pixels) {
  const colors = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4)
  for (let i = 0; i < colors.length; i += 1) { const color = colors[i]; colors[i] = 0xff000000 | ((color & 0xff) << 16) | (color & 0xff00) | ((color >>> 16) & 0xff) }
  return pixels
}

/** @param {import('./x11.js').X} x @param {import('./apps.js').Apps} apps */
export function openWindows(x, apps) {
  /** The window of the program itself. A window manager puts it into one of its own. @param {number} window @param {number} deep @returns {Promise<number | undefined>} */
  async function clientOf(window, deep = 0) {
    if ((await x.property(window, 'WM_STATE')).length > 0) return window
    if (deep === 3) return undefined
    const { children } = await x.inside(window)
    return (await Promise.all(children.map(child => clientOf(child, deep + 1)))).find(child => child !== undefined)
  }
  const screen = async () => (await x.size(x.root))?.area ?? { x: 0, y: 0, width: 1, height: 1 }

  /** A dialog often doesn't say by itself which program it is, such as in an office where one process is several programs. The window that it belongs to does. @param {number} client @param {number} pid @returns {Promise<string[]>} */
  async function classOf(client, pid) {
    const [parent = 0] = await x.numbers(client, 'WM_TRANSIENT_FOR')
    // Only in the same process, so that no program can pass for another one.
    const from = parent !== 0 && parent !== x.root && parent !== client && await x.process(parent) === pid ? parent : client
    return (await x.property(from, 'WM_CLASS')).toString().split('\0').filter(Boolean)
  }

  /** @param {number} frame @param {Area} all @returns {Promise<Window | undefined>} */
  async function read(frame, all) {
    const [isShown, size] = await Promise.all([x.isShown(frame), x.size(frame)])
    if (!isShown || size === undefined) return undefined
    const whole = { ...size.area, width: size.area.width + size.border * 2, height: size.area.height + size.border * 2 }
    if (overlap(whole, all) === undefined || (whole.width <= 1 && whole.height <= 1)) return undefined
    const managed = await clientOf(frame)
    const client = managed ?? frame
    const pid = await x.process(client)
    const [windowClass, named, old, shadow, inner, corner] = await Promise.all([classOf(client, pid), x.property(client, '_NET_WM_NAME'), x.property(client, 'WM_NAME'), x.numbers(client, '_GTK_FRAME_EXTENTS'), x.size(client), x.corner(client)])
    const title = (named.length > 0 ? named : old).toString()
    return {
      frame, client, pid, title, whole, isManaged: managed !== undefined, area: without(whole, shadow),
      app: await apps.nameOf({ pid, windowClass }),
      isOverlay: title === OVERLAY_TITLE && pid === process.pid,
      inner: { ...(corner ?? { x: whole.x, y: whole.y }), width: inner?.area.width ?? whole.width, height: inner?.area.height ?? whole.height },
    }
  }

  /** @returns {Promise<Window[]>} the one on top first */
  async function all() {
    const [{ children }, whole] = await Promise.all([x.inside(x.root), screen()])
    return (await Promise.all(children.map(frame => read(frame, whole)))).filter(window => window !== undefined)
  }

  return {
    all,
    /** The window that gets the keys. @param {Window[]} windows */
    async front(windows) {
      let window = await x.focused()
      for (let deep = 0; window > 1 && deep < 10; deep += 1) {
        const { parent } = await x.inside(window)
        if (parent === x.root || parent === 0) break
        window = parent
      }
      const found = windows.find(({ frame }) => frame === window)
      // A lock or a launcher lies over everything and takes the keys without asking the window manager.
      const over = found === undefined ? undefined : windows.slice(0, windows.indexOf(found)).find(({ isManaged, isOverlay, area, app }) => !isManaged && !isOverlay && app !== found.app && holds(area, found.area))
      return over ?? found
    },
    /** @param {{ client: number }} window */
    async raise({ client }) { await x.tellManager(client, '_NET_ACTIVE_WINDOW', [2, 0, 0, 0, 0]) },
    /**
     * The screen as RGBA. Where a program puts the windows together, it may draw things of its own over them that nobody
     * can name, such as messages. There every window is asked for its own pixels.
     * @param {readonly string[]} allowed @param {AbortSignal} signal
     */
    async shoot(allowed, signal) {
      const area = await screen()
      const { width, height } = area
      const pixels = Buffer.alloc(width * height * 4)
      if (await x.owner('_NET_WM_CM_S0') === 0) (await x.pixels(x.root, area)).copy(pixels)
      else {
        for (const { frame, whole, app } of (await all()).filter(({ isOverlay }) => !isOverlay).reverse()) {
          signal.throwIfAborted()
          const part = overlap(whole, area)
          if (part === undefined || !allowed.includes(app)) continue
          const own = await x.pixels(frame, { ...part, x: part.x - whole.x, y: part.y - whole.y }).catch(() => undefined)
          for (let y = 0; own !== undefined && y < part.height; y += 1) own.copy(pixels, ((part.y + y) * width + part.x) * 4, y * part.width * 4, (y + 1) * part.width * 4)
        }
      }
      return { area, width, height, pixels: redFirst(pixels) }
    },
  }
}
/** @typedef {ReturnType<typeof openWindows>} Windows */
