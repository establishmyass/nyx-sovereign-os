/** Delivery is shared with the service worker. Only the page manages UI and retry timers. */
import { db, leave } from './api.js'
import * as live from './live.js'

let line = Promise.resolve()
let delay = 1000
let timer

export function sendOutbox() {
  line = line.then(sendAll, sendAll)
  return line
}

async function sendAll() {
  clearTimeout(timer)
  for (;;) {
    const state = await db.sendNext().catch(() => 'retry')
    if (state === 'signed-out') return leave()
    if (state === 'retry') {
      const worker = /** @type {any} */ (await navigator.serviceWorker?.getRegistration().catch(() => undefined))
      await worker?.sync?.register('nyx-outbox').catch(() => undefined)
      if (live.isOnline) {
        timer = setTimeout(() => { void sendOutbox() }, delay)
        delay = Math.min(delay * 2, 30_000)
      }
      return
    }
    delay = 1000
    if (state === 'empty') return
  }
}
