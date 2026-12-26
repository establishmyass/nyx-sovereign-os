/** The one line from this computer to the owner's server. It dials out, so nothing here listens for anybody. */

import { LIMITS, NEWER_LINE, PATH, PROTOCOL, REMOVED, readMessage, writeMessage } from './messages.js'

/**
 * `removed`: the server doesn't know this computer any more. `blocked`: it does, but the line doesn't open.
 * @typedef {'connecting' | 'connected' | 'away' | 'blocked' | 'removed'} LinkState
 */

const FIRST_WAIT_MS = 1000
const LONGEST_WAIT_MS = 60_000

/**
 * @param {object} options
 * @param {string} options.server such as https://nyx.example.com
 * @param {string} options.id
 * @param {string} options.key
 * @param {() => Promise<string>} options.missing what she can't do without, for the server to say
 * @param {(question: import('./messages.js').Question, signal: AbortSignal) => Promise<{ ok: object, picture?: Buffer }>} options.answer
 * @param {() => void} options.lost everything that runs has to end
 * @param {(state: LinkState) => void} [options.onState]
 * @param {number} [options.beatMs] how often it looks whether the server still speaks
 * @param {number} [options.silenceMs]
 * @param {number} [options.waitMs] before it dials again, for the first time
 */
export function openLink({ server, id, key, missing, answer, lost, onState = () => undefined, beatMs = LIMITS.beatMs, silenceMs = LIMITS.silenceMs, waitMs = FIRST_WAIT_MS }) {
  const headers = { 'x-nyx-node': id, authorization: `Bearer ${key}` }
  const address = new URL(PATH, server)
  /** @type {WebSocket | undefined} */
  let socket
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let again
  let wait = waitMs
  let isClosed = false
  /** @type {LinkState} */
  let state = 'connecting'
  const setState = (/** @type {LinkState} */ next) => { if (next !== state) { state = next; onState(next) } }

  /** Why it doesn't open. The server answers a plain request with a right key by 426. @returns {Promise<LinkState>} */
  async function reason() {
    try {
      const response = await fetch(address, { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) })
      const body = await response.json().catch(() => ({}))
      // Only Nyx herself may say that the key is gone, and not a proxy on the way.
      if (response.status === 401 && body?.error === 'unauthorized') return 'removed'
      return response.status === 426 && body?.error === 'upgrade_required' ? 'blocked' : 'away'
    } catch {
      return 'away'
    }
  }

  function dial() {
    const url = new URL(address)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const mine = socket = new WebSocket(url, /** @type {any} */ ({ protocols: [PROTOCOL], headers }))
    mine.binaryType = 'arraybuffer'
    /** What the server asked and has no answer yet. @type {Map<number, AbortController>} */
    const open = new Map()
    let lastHeard = Date.now()
    let wasOpen = false
    let isOver = false
    /** What the server heard last about it. @type {string | undefined} */
    let said
    const send = (/** @type {string | Buffer} */ message) => { if (mine.readyState === WebSocket.OPEN) mine.send(/** @type {any} */ (message)) }
    const tellMissing = async () => {
      const words = await missing().catch(error => error instanceof Error ? error.message : String(error))
      if (words !== said) { said = words; send(writeMessage({ event: 'ready', missing: words.slice(0, 1000) })) }
    }
    const pulse = setInterval(() => {
      // Whoever pulls the plug closes nothing. Then the time says it.
      if (Date.now() - lastHeard > silenceMs) { over(1006); return }
      // What was missing may be there by now.
      if (wasOpen && said !== '') void tellMissing()
    }, beatMs)

    const over = (/** @type {number} */ code) => {
      if (isOver) return
      isOver = true
      clearInterval(pulse)
      for (const controller of open.values()) controller.abort(new Error('The line to the server is gone.'))
      lost()
      try { mine.close() } catch { /* It is closed already. */ }
      if (isClosed) return
      if (code === REMOVED) { isClosed = true; setState('removed'); return }
      setState('away')
      void (wasOpen ? Promise.resolve(/** @type {LinkState} */ ('away')) : reason()).then((why) => {
        if (isClosed) return
        setState(why)
        if (why === 'removed') { isClosed = true; return }
        // The same key at work twice would push itself out again and again.
        const after = code === NEWER_LINE || why === 'blocked' ? LONGEST_WAIT_MS : wait
        wait = Math.min(wait * 2, LONGEST_WAIT_MS)
        again = setTimeout(dial, after * (0.8 + Math.random() * 0.4))
      })
    }

    mine.addEventListener('open', () => {
      if (isOver) return
      ;[wasOpen, wait, lastHeard] = [true, waitMs, Date.now()]
      setState('connected')
      void tellMissing()
    })
    mine.addEventListener('close', ({ code }) => { over(code) })
    mine.addEventListener('error', () => { over(1006) })
    mine.addEventListener('message', ({ data }) => {
      if (isOver) return
      lastHeard = Date.now()
      let message
      try {
        if (typeof data !== 'string' || data.length > LIMITS.fromServerBytes) throw new Error('This is no question.')
        message = readMessage(data)
      } catch (error) {
        // A question that it doesn't know gets an answer, so that nobody waits for one.
        const number = numberIn(data)
        if (number !== undefined) send(writeMessage({ id: number, error: error instanceof Error ? error.message : String(error) }))
        return
      }
      if ('beat' in message) { send(writeMessage({ beat: true })); return }
      if ('cancel' in message) { open.get(message.cancel)?.abort(new Error('It was taken back.')); return }
      const { id: number } = message
      const controller = new AbortController()
      open.set(number, controller)
      answer(message, AbortSignal.any([controller.signal, AbortSignal.timeout(LIMITS.answerMs)])).then(({ ok, picture }) => {
        const reply = writeMessage({ id: number, ok }, picture)
        send(reply.length > LIMITS.fromComputerBytes ? writeMessage({ id: number, error: 'The picture is too large to send.' }) : reply)
      }, (error) => {
        send(writeMessage({ id: number, error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) }))
      }).finally(() => { open.delete(number) })
    })
  }
  dial()

  return {
    /** @param {object} event what happened here */
    tell: (event) => { if (socket?.readyState === WebSocket.OPEN) socket.send(writeMessage(event)) },
    get state() { return state },
    close() {
      isClosed = true
      clearTimeout(again)
      lost()
      socket?.close(1000)
    },
  }
}

/** @param {unknown} data */
function numberIn(data) {
  try { const { id } = JSON.parse(String(data)); return Number.isSafeInteger(id) ? id : undefined } catch { return undefined }
}
