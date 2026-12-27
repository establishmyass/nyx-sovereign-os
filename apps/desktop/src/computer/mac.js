/**
 * The driver for macOS. osascript, which every Mac brings, runs mac/hands.js and mac/ears.js: the first uses the
 * accessibility service and the events of macOS, and the second hears the owner's mouse and keyboard.
 */

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { helpedDriver } from './helper/driver.js'

const NEEDS = {
  accessibility: 'Nyx may not press or type on this Mac yet. Open System Settings, Privacy & Security, Accessibility, and switch Nyx on.',
  listening: 'Nyx can\'t notice your own mouse and keyboard yet. Open System Settings, Privacy & Security, Input Monitoring, and switch Nyx on.',
}
const NO_PICTURE = 'macOS doesn\'t let Nyx see the screen. The owner can allow it under System Settings, Privacy & Security, Screen Recording, and then start Nyx again. What stands there as text works without it.'

/** @param {string} file @param {string[]} more @returns {import('./helper/process.js').Command} */
const osascript = (file, ...more) => ({ program: '/usr/bin/osascript', args: ['-l', 'JavaScript', fileURLToPath(new URL(`mac/${file}`, import.meta.url)), ...more] })
/** @param {string} why */
const words = why => `The part of Nyx that sees and presses stopped. macOS said: ${why.split('\n')[0]?.trim().slice(0, 300)}`

/** @param {{ hands?: import('./helper/process.js').Command, ears?: import('./helper/process.js').Command, run?: (program: string, args: string[], options: { signal: AbortSignal }) => Promise<unknown> }} [options] */
export function openDriver({ hands = osascript('hands.js', String(process.pid)), ears = osascript('ears.js'), run = promisify(execFile) } = {}) {
  return helpedDriver({
    hands, ears, words,
    missing: lacks => lacks.map(name => NEEDS[/** @type {keyof typeof NEEDS} */ (name)]).join(' '),
    async shoot(ask, signal) {
      const { isAllowed, area } = await ask({ do: 'screen' }, signal)
      if (!isAllowed) throw new Error(NO_PICTURE)
      // screencapture only writes into a file. Nobody else may read this folder, and it is gone right after.
      const folder = await mkdtemp(join(tmpdir(), 'nyx-screen-'))
      try {
        const file = join(folder, 'screen.png')
        await run('/usr/sbin/screencapture', ['-x', '-t', 'png', `-R${area.x},${area.y},${area.width},${area.height}`, file], { signal })
        return { area, png: await readFile(file) }
      } finally {
        await rm(folder, { recursive: true, force: true })
      }
    },
    open: async ({ path = '' }, _, signal) => { await run('/usr/bin/open', ['-a', path], { signal }) },
  })
}
