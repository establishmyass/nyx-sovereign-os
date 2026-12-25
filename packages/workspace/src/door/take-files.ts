/**
 * Runs as the user of a plugin, in its folder, before the plugin starts there. It writes down what the plugin kept in the
 * app's container before its program ran here, such as a token of a sign-in. That happens once.
 * @module @nyx-os/workspace/door/take-files
 */

import { createWriteStream, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { readFrames } from './frames.ts'

const DONE = '.nyx-has-its-files'

if (!existsSync(DONE)) {
  const files = readFrames(process.stdin)
  for (let next = await files.next(); next.done !== true; next = await files.next()) {
    const { path, mode, content } = next.value
    mkdirSync(dirname(path), { recursive: true })
    await pipeline(content, createWriteStream(path, { mode }))
  }
  writeFileSync(DONE, '')
}
// The line stays open until the app lets go of it.
process.exit(0)
