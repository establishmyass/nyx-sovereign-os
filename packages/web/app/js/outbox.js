/** Sends what the owner wrote, also what waited for the connection, from whichever screen is open. */

import { OfflineError, SignedOutError, call, db } from './api.js'
import * as live from './live.js'

/** Only one sends at a time, so that messages keep the order in which they were written. */
let line = Promise.resolve()

/** Send what waits. It ends when everything is with her, or when the line is down. */
export function sendOutbox() {
  line = line.then(sendAll, sendAll)
  return line
}

/** The first message that hasn't been refused. The list is read again for each one, because more can come meanwhile. */
const next = async () => (await db.outbox()).find((/** @type {any} */ message) => message.problem === undefined)

async function sendAll() {
  for (let message = await next(); message !== undefined; message = await next()) {
    try {
      await call(message.background ? '/api/tasks' : '/api/messages', message)
      await db.dropFromOutbox(message.clientKey)
    } catch (error) {
      if (error instanceof SignedOutError) return
      if (error instanceof OfflineError) {
        // Where the browser can, it goes on when the app is closed.
        const worker = /** @type {any} */ (await navigator.serviceWorker?.getRegistration())
        await worker?.sync?.register('nyx-outbox').catch(() => undefined)
        // When the line comes back, it begins again.
        if (!live.isOnline) return
        await new Promise((done) => { setTimeout(done, 3000) })
      } else await db.addToOutbox({ ...message, problem: error instanceof Error ? error.message : String(error) })
    }
  }
}
