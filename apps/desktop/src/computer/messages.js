/**
 * The computer's side of what it and the server say to each other. It is written down, with examples, in
 * packages/slots/computer-protocol.json, and the tests of both sides read that file.
 */

export const PATH = '/nyx/computer'
export const PROTOCOL = 'nyx-computer.1'
export const LIMITS = { fromServerBytes: 262_144, fromComputerBytes: 12_582_912, perSecond: 60, answerMs: 60_000, beatMs: 15_000, silenceMs: 40_000, sessionMs: 3_600_000, things: 400, nameLetters: 300, valueLetters: 2000 }
/** Why the server closes a line. */
export const NEWER_LINE = 4000
export const REMOVED = 4001

/** @typedef {{ thing: string } | { x: number, y: number }} Spot */
/**
 * @typedef {{ do: 'press', at: Spot, button: 'left' | 'right', times: 1 | 2 }
 *   | { do: 'type', at?: Spot, text: string }
 *   | { do: 'keys', keys: string }
 *   | { do: 'scroll', at?: Spot, by: number }
 *   | { do: 'drag', at: Spot, to: Spot }
 *   | { do: 'open', app: string }} Act
 */
/**
 * @typedef {{ id: number, do: 'developer', request: Record<string, unknown> }
 *   | { id: number, do: 'apps' }
 *   | { id: number, do: 'open', session: string, apps: string[], forMs: number }
 *   | { id: number, do: 'look', session: string, picture: boolean, whole: boolean }
 *   | { id: number, do: 'act', session: string, state: string, act: Act }
 *   | { id: number, do: 'give', session: string, to: 'her' | 'owner' }
 *   | { id: number, do: 'close', session: string }} Question
 */

const isText = (/** @type {unknown} */ value, most = 1000) => typeof value === 'string' && value !== '' && value.length <= most
const isPlace = (/** @type {unknown} */ value) => Number.isInteger(value) && Math.abs(/** @type {number} */ (value)) <= 100_000
/** @param {any} spot @returns {Spot | undefined} */
function readSpot(spot) {
  if (isText(spot?.thing, 40)) return { thing: spot.thing }
  return isPlace(spot?.x) && isPlace(spot?.y) ? { x: spot.x, y: spot.y } : undefined
}

/** @param {any} act @returns {Act | undefined} */
function readAct(act) {
  const at = readSpot(act?.at)
  // A place that makes no sense isn't the same as none.
  if (at === undefined && act?.at !== undefined) return undefined
  const place = at === undefined ? {} : { at }
  switch (act?.do) {
    case 'press': return at === undefined ? undefined : { do: 'press', at, button: act.button === 'right' ? 'right' : 'left', times: act.times === 2 ? 2 : 1 }
    case 'type': return isText(act.text, 100_000) ? { do: 'type', text: act.text, ...place } : undefined
    case 'keys': return isText(act.keys, 100) ? { do: 'keys', keys: act.keys } : undefined
    case 'scroll': return Number.isFinite(act.by) && Math.abs(act.by) <= 100 ? { do: 'scroll', by: act.by, ...place } : undefined
    case 'drag': { const to = readSpot(act.to); return at === undefined || to === undefined ? undefined : { do: 'drag', at, to } }
    case 'open': return isText(act.app, 200) ? { do: 'open', app: act.app } : undefined
    default: return undefined
  }
}

/**
 * Read one message. What isn't in the protocol is an error.
 * @param {string} text @returns {Question | { cancel: number } | { beat: true }}
 */
export function readMessage(text) {
  const wrong = () => new Error('The server said something that this app doesn\'t know. Is one of them older than the other?')
  let said
  try { said = JSON.parse(text) } catch { throw wrong() }
  if (said?.beat === true) return { beat: true }
  if (Number.isSafeInteger(said?.cancel)) return { cancel: said.cancel }
  const { id, session, apps, forMs, state, to } = said ?? {}
  if (!Number.isSafeInteger(id)) throw wrong()
  if (said.do === 'developer' && said.request && typeof said.request === 'object' && !Array.isArray(said.request)) return { id, do: 'developer', request: said.request }
  if (said.do === 'apps') return { id, do: 'apps' }
  if (!isText(session, 100)) throw wrong()
  if (said.do === 'open' && Array.isArray(apps) && apps.length > 0 && apps.length <= 100 && apps.every(app => isText(app, 200)) && Number.isFinite(forMs) && forMs > 0) return { id, do: 'open', session, apps, forMs: Math.min(forMs, LIMITS.sessionMs) }
  if (said.do === 'look') return { id, do: 'look', session, picture: said.picture === true, whole: said.whole === true }
  const act = said.do === 'act' && isText(state, 200) ? readAct(said.act) : undefined
  if (act !== undefined) return { id, do: 'act', session, state, act }
  if (said.do === 'give' && (to === 'her' || to === 'owner')) return { id, do: 'give', session, to }
  if (said.do === 'close') return { id, do: 'close', session }
  throw wrong()
}

/** An answer, or what the computer tells by itself. A picture goes behind the JSON, as it is. @param {object} said @param {Buffer} [picture] */
export function writeMessage(said, picture) {
  const json = JSON.stringify(said)
  if (picture === undefined) return json
  const body = Buffer.from(json)
  const head = Buffer.alloc(4)
  head.writeUInt32BE(body.length)
  return Buffer.concat([head, body, picture])
}
