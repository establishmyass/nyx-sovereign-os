/**
 * Runs in the container of her desktop, as a user without rights. It starts the screen, the window manager and the way
 * in for Nyx. When one of them ends, all of it ends, and Docker starts it again.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { openDoor } from '../../../apps/desktop/src/computer/door.js'
import { openDriver } from '../../../apps/desktop/src/computer/linux.js'
import { openOwner } from '../../../apps/desktop/src/computer/linux/owner.js'

const SOCKET = join(process.env['NYX_DESKTOP_DOOR'] ?? '/run/nyx-desktop', 'desktop.sock')
const RUN = '/tmp/run'
const SIZE = /^\d{3,4}x\d{3,4}$/.test(process.env['NYX_DESKTOP_SIZE'] ?? '') ? process.env['NYX_DESKTOP_SIZE'] : '1280x800'
const note = (/** @type {string} */ words) => { console.log(`${new Date().toISOString()} ${words}`) }

let isEnding = false
/** @param {string} what @param {string} program @param {string[]} args */
function start(what, program, args) {
  const child = spawn(program, args, { stdio: 'ignore' })
  const ended = (/** @type {unknown} */ why) => { if (!isEnding) { note(`${what} ended (${why}), so all starts again.`); process.exit(1) } }
  child.once('error', (error) => { ended(error.message) })
  child.once('exit', (code, signal) => { ended(code ?? signal) })
}
/** @param {string} what @param {() => unknown} isThere */
async function until(what, isThere) {
  for (let i = 0; i < 100; i += 1) {
    if (await isThere()) return
    await new Promise((done) => { setTimeout(done, 100) })
  }
  throw new Error(`${what} didn't start.`)
}

const ways = Object.values(networkInterfaces()).flat().filter(way => way?.internal === false).map(way => way?.address)
if (ways.length > 0) {
  note(`Her desktop stays off, because it has a network (${ways.join(', ')}). In docker-compose.yml it has none.`)
  setInterval(() => undefined, 3_600_000)
} else {
  // What an earlier start left behind would say that the screen is taken.
  for (const path of ['/tmp/.X99-lock', '/tmp/.X11-unix/X99', join(RUN, 'bus')]) rmSync(path, { force: true })
  mkdirSync('/tmp/.X11-unix', { recursive: true, mode: 0o1777 })
  mkdirSync(RUN, { recursive: true, mode: 0o700 })
  Object.assign(process.env, { DISPLAY: ':99', XDG_RUNTIME_DIR: RUN, XDG_SESSION_TYPE: 'x11', DBUS_SESSION_BUS_ADDRESS: `unix:path=${RUN}/bus`, LANG: 'C.UTF-8' })

  start('The screen', 'Xvfb', [':99', '-screen', '0', `${SIZE}x24`, '-nolisten', 'tcp'])
  await until('The screen', () => existsSync('/tmp/.X11-unix/X99'))
  start('The bus', 'dbus-daemon', ['--session', '--nofork', `--address=${process.env['DBUS_SESSION_BUS_ADDRESS']}`])
  await until('The bus', () => existsSync(join(RUN, 'bus')))
  start('The window manager', 'openbox', [])
  const driver = await openDriver()
  await until('The desktop', async () => await driver.missing() === '')
  const owner = await openOwner(':99')
  const door = await openDoor({ path: SOCKET, driver, owner })
  note('Her desktop is there. It has no network.')
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) process.once(signal, () => {
    isEnding = true
    void door.close().finally(() => { process.exit(0) })
  })
}
