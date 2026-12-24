/** Builds the app for the computer it runs on: Linux, Windows or macOS. Usage: pnpm package */

import { rmSync } from 'node:fs'
import { OUT } from './electron.js'

rmSync(OUT, { recursive: true, force: true })
if (process.platform === 'linux') await import('./package-linux.js')
else if (process.platform === 'win32') await import('./package-windows.js')
else if (process.platform === 'darwin') await import('./package-mac.js')
else throw new Error('There is no Nyx app for this system. Open her in the browser instead.')
