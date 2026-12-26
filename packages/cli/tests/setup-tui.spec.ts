import { statSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { interactiveConfirm, interactiveSelect, readMaskedLine } from '../src/setup-tui.ts'

/** A terminal that a test types into. */
class Terminal extends PassThrough {
  isTTY = true
  isRaw = false

  setRawMode(isRaw: boolean): this {
    this.isRaw = isRaw
    return this
  }
}

const CONTROLS: readonly [string, (input: Terminal, output: Terminal) => Promise<unknown>][] = [
  ['a list', (input, output) => interactiveSelect(input, output, 'Pick one', [{ value: 'one', label: 'One' }])],
  ['a yes or no', (input, output) => interactiveConfirm(input, output, 'Sure?')],
  ['a hidden line', (input, output) => readMaskedLine(input, output, 'Password')],
]
const ENTER = '\r'
const CTRL_C = '\x03'

describe('the setup on a terminal', () => {
  // While somebody still reads the keyboard, Node doesn't end, and the installer waits forever after "Finish".
  it.each(CONTROLS)('lets go of the keyboard after %s', async (_name, ask) => {
    for (const key of [ENTER, CTRL_C]) {
      const input = new Terminal()
      const output = new Terminal()
      output.resume()
      const answer = ask(input, output)
      input.write(key)
      if (key === CTRL_C) await expect(answer).rejects.toThrow('Setup cancelled by user.')
      else await answer
      expect(input.isPaused()).toBe(true)
      expect(input.isRaw).toBe(false)
    }
  })
})

it.skipIf(process.platform === 'win32')('keeps sovereignctl a program that can be run', () => {
  expect(statSync(join(import.meta.dirname, '../../../deploy/vps/sovereignctl')).mode & 0o111).toBe(0o111)
})
