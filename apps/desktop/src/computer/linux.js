/** The driver for Linux. README.md says what it has to do, and `linux/` holds its parts. */

import { openApps } from './linux/apps.js'
import { openBus } from './linux/dbus.js'
import { openHand } from './linux/desktop.js'
import { openTree, sessionBus } from './linux/tree.js'
import { openWaylandDesktop } from './linux/wayland-desktop.js'
import { openX11Desktop } from './linux/x11-desktop.js'

/** @typedef {import('./driver.js').Driver} Driver */

/** @param {NodeJS.ProcessEnv} env */
const isOnWayland = env => (env['XDG_SESSION_TYPE'] || (env['WAYLAND_DISPLAY'] ? 'wayland' : 'x11')) === 'wayland'

/** @param {NodeJS.ProcessEnv} env */
async function connect(env) {
  const session = await openBus(sessionBus(env)).catch(() => { throw new Error('Nyx doesn\'t find the desktop that you are signed in to. Start her app from the menu of your desktop.') })
  const tree = await openTree(session)
  const apps = openApps(env)
  const desktop = await (isOnWayland(env) ? openWaylandDesktop({ session, tree, apps, env }) : openX11Desktop({ display: env['DISPLAY'] ?? '', tree, apps }))
  return {
    desktop, hand: openHand({ desktop, tree, apps }),
    get isOpen() { return session.isOpen && tree.isOpen && desktop.isOpen },
    async close() { await desktop.close(); tree.close(); session.close() },
  }
}

/** @param {NodeJS.ProcessEnv} [env] @returns {Promise<Driver>} */
export async function openDriver(env = process.env) {
  /** @type {ReturnType<typeof connect> | undefined} */
  let line
  /** The desktop, and again when it went away. */
  async function here() {
    const mine = line
    const old = await mine?.catch(() => undefined)
    // Somebody else may have dialed again meanwhile.
    if (line === mine && (old === undefined || !old.isOpen)) { void old?.close(); line = connect(env) }
    return /** @type {ReturnType<typeof connect>} */ (line)
  }
  return {
    missing: () => here().then(({ desktop }) => desktop.missing()).catch(error => error.message),
    apps: async () => (await here()).hand.apps(),
    listen: async ears => (await here()).desktop.listen(ears),
    look: async (apps, signal) => (await here()).hand.look(apps, signal),
    front: async signal => (await here()).hand.front(signal),
    // Wayland gives no picture without the owner choosing the window each time.
    ...(isOnWayland(env) ? {} : { shoot: async (/** @type {AbortSignal} */ signal) => { const { desktop } = await here(); if (desktop.shoot === undefined) throw new Error('This screen gives no picture.'); return desktop.shoot(signal) } }),
    act: async (step, signal) => (await here()).hand.act(step, signal),
    letGo: async () => { await (await line?.catch(() => undefined))?.desktop.letGo() },
    close: async () => { const old = line; line = undefined; await (await old?.catch(() => undefined))?.close() },
  }
}
