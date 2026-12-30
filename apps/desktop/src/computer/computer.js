/**
 * A computer that Nyx can use, put together: the driver, what keeps the owner safe, and the line to the server. It needs
 * no Electron.
 */

import { hostname } from 'node:os'
import { openDesk } from './desk.js'
import { openLink } from './link.js'

/** @typedef {{ id: string, key: string }} Pairing */

/** @type {Record<string, string>} */
const PLATFORMS = { linux: 'linux', darwin: 'macos', win32: 'windows' }

/**
 * Give the six digits, and get the key of this computer.
 * @param {string} server @param {string} code @param {string} id made here, so that another computer with the same name stays apart
 * @param {(url: string, options: RequestInit) => Promise<Response>} [send]
 * @returns {Promise<Pairing>}
 */
export async function pair(server, code, id, send = fetch) {
  const digits = code.replace(/\s/g, '')
  if (!/^\d{6}$/.test(digits)) throw new Error('Type the six digits.')
  const name = hostname().replace(/\.(?:local|lan|home)$/i, '') || 'My computer'
  let answer
  try {
    answer = await send(new URL('/nyx/mesh/pair', server).href, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: digits, nodeId: id, name, platform: PLATFORMS[process.platform] ?? 'linux' }), signal: AbortSignal.timeout(20_000), redirect: 'error' })
  } catch {
    throw new Error('Your server can\'t be reached right now.')
  }
  const { nodeId, meshSecret } = await answer.json().catch(() => ({}))
  if (answer.status === 429) throw new Error('Too many wrong tries. Wait a minute.')
  if (!answer.ok || typeof nodeId !== 'string' || typeof meshSecret !== 'string' || !meshSecret) throw new Error(answer.status === 401 ? 'These digits are wrong or too old. Get new ones.' : 'Your server didn\'t take it. Try again.')
  return { id: nodeId, key: meshSecret }
}

/**
 * @param {Pairing & { developer?: (q:Record<string, unknown>)=>Promise<object> } & Pick<Parameters<typeof openDesk>[0], 'driver' | 'show' | 'unseen' | 'platform'> & Pick<Parameters<typeof openLink>[0], 'server' | 'onState' | 'beatMs' | 'silenceMs' | 'waitMs'>} options
 */
export function connectComputer({ driver, show, unseen, platform, id, key, developer, ...line }) {
  /** @type {ReturnType<typeof openLink> | undefined} */
  let link
  const desk = openDesk({ driver, tell: event => link?.tell(event), ...(show === undefined ? {} : { show }), ...(unseen === undefined ? {} : { unseen }), ...(platform === undefined ? {} : { platform }) })
  link = openLink({ ...line, id, key, missing: () => driver.missing(), answer: async (q, signal) => q.do === 'developer' && developer ? { ok: await developer(q.request) } : desk.answer(q, signal), lost: () => desk.end() })
  const { close } = link
  return { desk, get state() { return link.state }, close: async () => { close(); await driver.close() } }
}
