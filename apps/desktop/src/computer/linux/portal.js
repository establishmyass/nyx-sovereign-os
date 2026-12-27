/**
 * The door that desktops have on Wayland for programs that press keys. The desktop asks the owner itself, shows a sign
 * while the door is open, and the owner can close it there at any time.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { variant } from './dbus.js'

const DESKTOP = 'org.freedesktop.portal.Desktop'
const PLACE = '/org/freedesktop/portal/desktop'
const REMOTE = 'org.freedesktop.portal.RemoteDesktop'
const KEYBOARD = 1
const UNTIL_REVOKED = 2
/** Long enough for the owner to read the question and answer it. */
const ASK_MS = 300_000

/** The desktop gives a word for the next time, so that it doesn't ask again. */
const wordFile = (/** @type {NodeJS.ProcessEnv} */ env) => join(env['XDG_STATE_HOME'] || join(homedir(), '.local/state'), 'nyx-desktop', 'keyboard-door')

/** @typedef {{ press: (sign: number, isDown: boolean) => Promise<void>, close: () => void }} Door */

/** @param {import('./dbus.js').Bus} bus @param {NodeJS.ProcessEnv} [env] */
export function openPortal(bus, env = process.env) {
  /** With its name, the question of the desktop says who asks. An older desktop, or Nyx from a folder, doesn't have that. */
  const named = bus.call(DESKTOP, PLACE, 'org.freedesktop.host.portal.Registry', 'Register', 'sa{sv}', ['nyx-desktop', {}]).catch(() => undefined)

  /** Ask for something that is answered later, maybe by the owner. @param {string} member @param {string} sig @param {unknown[]} args @param {Record<string, import('./dbus.js').Variant>} options @returns {Promise<Record<string, any>>} */
  async function request(member, sig, args, options = {}) {
    const token = `nyx${randomBytes(6).toString('hex')}`
    const path = `${PLACE}/request/${bus.name.slice(1).replaceAll('.', '_')}/${token}`
    let stop = () => {}
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    try {
      /** @type {Promise<Record<string, any>>} */
      const answer = new Promise((done, fail) => {
        timer = setTimeout(() => { fail(new Error('Nobody answered the question of your desktop.')) }, ASK_MS)
        bus.on({ path, face: 'org.freedesktop.portal.Request', member: 'Response' }, ([code, results]) => {
          if (code === 0) done(results)
          else fail(new Error('Your desktop didn\'t let Nyx use the keyboard.'))
        }).then((off) => { stop = off; return bus.call(DESKTOP, PLACE, REMOTE, member, `${sig}a{sv}`, [...args, { ...options, handle_token: variant('s', token) }]) }).catch(fail)
      })
      return await answer
    } finally { clearTimeout(timer); stop() }
  }

  return {
    /** Whether this desktop has such a door. */
    async exists() {
      const [kinds] = await bus.call(DESKTOP, PLACE, 'org.freedesktop.DBus.Properties', 'Get', 'ss', [REMOTE, 'AvailableDeviceTypes']).catch(() => [0])
      return (kinds & KEYBOARD) !== 0
    },
    wasAllowed: async () => (await readFile(wordFile(env), 'utf8').catch(() => '')) !== '',
    /** @param {() => void} closed the owner ended it in the desktop @returns {Promise<Door>} */
    async open(closed) {
      await named
      const word = await readFile(wordFile(env), 'utf8').catch(() => '')
      const { session_handle: session } = await request('CreateSession', '', [], { session_handle_token: variant('s', `nyx${randomBytes(6).toString('hex')}`) })
      const close = () => { void bus.call(DESKTOP, session, 'org.freedesktop.portal.Session', 'Close').catch(() => undefined) }
      try {
        await request('SelectDevices', 'o', [session], { types: variant('u', KEYBOARD), persist_mode: variant('u', UNTIL_REVOKED), ...(word === '' ? {} : { restore_token: variant('s', word) }) })
        const { devices = 0, restore_token: next = '' } = await request('Start', 'os', [session, ''])
        if ((devices & KEYBOARD) === 0) throw new Error('Your desktop didn\'t let Nyx use the keyboard.')
        await mkdir(dirname(wordFile(env)), { recursive: true, mode: 0o700 })
        await writeFile(wordFile(env), next, { mode: 0o600 })
      } catch (error) { close(); throw error }
      const stop = await bus.on({ path: session, face: 'org.freedesktop.portal.Session', member: 'Closed' }, closed)
      return {
        press: async (sign, isDown) => { await bus.call(DESKTOP, PLACE, REMOTE, 'NotifyKeyboardKeysym', 'oa{sv}iu', [session, {}, sign, isDown ? 1 : 0]) },
        close: () => { stop(); close() },
      }
    },
  }
}
