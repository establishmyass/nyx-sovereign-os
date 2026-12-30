/** Starts the app with the desktop. Linux desktops read a file for that, and Electron doesn't write it. */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const xdgHome = process.env.XDG_CONFIG_HOME
const configRoot = typeof xdgHome === 'string' && xdgHome !== '' && isAbsolute(xdgHome) ? xdgHome : join(homedir(), '.config')

/** @param {string} value Quote one part of an Exec line, as the desktop entry rules say. */
export const quote = (value) => {
  if (/[\0\r\n]/.test(value)) {
    throw new Error('Autostart command argument must not contain control newlines or NUL bytes.')
  }
  return `"${value.replaceAll('\\', '\\\\\\\\').replace(/(["`$])/g, '\\\\$1').replaceAll('%', '%%')}"`
}

/** @param {boolean} on @param {string[]} command */
export function setAutostart(on, command, developer = false) {
  const file = join(configRoot, 'autostart', developer ? 'nyx-developer.desktop' : 'nyx-desktop.desktop')
  if (!on) {
    rmSync(file, { force: true })
    return
  }
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(file, `[Desktop Entry]
Type=Application
Name=${developer ? 'Nyx Developer' : 'Nyx'}
Comment=Start ${developer ? 'Nyx Developer' : 'Nyx'} in the background
Exec=${[...command, '--hidden'].map(quote).join(' ')}
Icon=nyx-desktop
X-GNOME-Autostart-enabled=true
`, { mode: 0o600 })
}
