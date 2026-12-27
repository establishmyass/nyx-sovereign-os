/**
 * An address in her workspace that leads to the app. Nothing in there can open a line to the app, so the app opens some
 * itself and leaves them here. A program that comes gets one of them. Who it is, the app has to find out.
 * @module @nyx-os/workspace/door/inward
 */

import type { Duplex } from 'node:stream'

const MOST_WAITING = 50
const TO_WAIT_MS = 10_000

export class Inward {
  private readonly parked = new Set<Duplex>()
  private readonly waiting = new Set<(line: Duplex) => void>()

  /** A line that the app has opened and doesn't use yet. */
  offer(line: Duplex): void {
    line.on('error', () => undefined)
    line.write('HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: nyx-program\r\n\r\n')
    const [first] = this.waiting
    if (first !== undefined) { first(line); return }
    this.parked.add(line)
    line.once('close', () => { this.parked.delete(line) })
  }

  /** A program came to the address. */
  take(near: Duplex): void {
    near.on('error', () => undefined)
    const give = (line: Duplex): void => {
      this.waiting.delete(give)
      clearTimeout(timer)
      near.on('close', () => { line.destroy() })
      line.on('close', () => { near.destroy() })
      near.pipe(line).pipe(near)
    }
    const timer = setTimeout(() => { this.waiting.delete(give); near.destroy() }, TO_WAIT_MS)
    near.once('close', () => { clearTimeout(timer); this.waiting.delete(give) })
    const [line] = this.parked
    if (line !== undefined) { this.parked.delete(line); give(line) }
    else if (this.waiting.size < MOST_WAITING) this.waiting.add(give)
    else near.destroy()
  }
}
