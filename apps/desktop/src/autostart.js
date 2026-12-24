/** Starts the app with the desktop. Linux desktops read a file for that, and Electron doesn't write it. */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const file = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'autostart', 'nyx-desktop.desktop')

/** @param {string} value Quote one part of an Exec line, as the desktop entry rules say. */
export const quote = value => `"${value.replaceAll('\\', '\\\\\\\\').replace(/(["`$])/g, '\\\\$1').replaceAll('%', '%%')}"`

/** @param {boolean} on @param {string[]} command */
export function setAutostart(on, command) {
  if (!on) {
    rmSync(file, { force: true })
    return
  }
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, `[Desktop Entry]
Type=Application
Name=Nyx
Comment=Start Nyx in the background
Exec=${[...command, '--hidden'].map(quote).join(' ')}
Icon=nyx-desktop
X-GNOME-Autostart-enabled=true
`)
}
