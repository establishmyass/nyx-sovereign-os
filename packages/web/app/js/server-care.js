/**
 * The owner's yes to changes on the server. This device keeps a key that nobody can copy out of the browser. It is
 * connected once, with a code from the server. After that it signs the exact words of a step when the owner says yes,
 * and the server does nothing without that.
 */

import { call, db, load } from './api.js'
import { ask, h, say, toast, when } from './dom.js'
import { group, nothing, row } from './parts.js'

const KEY = 'server-care-key'
const words = new TextEncoder()
const base64 = (/** @type {ArrayBuffer} */ bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))

/** Letters and digits as the server writes them. O, I, 0 and 1 aren't among them. @param {string} typed */
export const readCode = typed => typed.toUpperCase().replace(/[^A-Z0-9]/g, '')

const kindOfDevice = () => {
  const agent = navigator.userAgent
  const kind = /iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) ? 'iPad' : /Android/.test(agent) ? 'Android phone' : /Mac/.test(agent) ? 'Mac' : /Windows/.test(agent) ? 'Windows PC' : 'Linux PC'
  return kind
}

/** @param {string} code @param {string} name */
export async function connect(code, name) {
  if (crypto.subtle === undefined) throw new Error('This needs a safe connection. Open Nyx at her https address, or through the tunnel.')
  const letters = readCode(code)
  if (letters.length !== 16) throw new Error('The code has 16 letters and digits.')
  // The key can sign, but no program can read it.
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const key = base64(await crypto.subtle.exportKey('spki', pair.publicKey))
  // It proves that the owner typed the code here. The code itself goes nowhere.
  const secret = await crypto.subtle.importKey('raw', words.encode(letters), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const proof = base64(await crypto.subtle.sign('HMAC', secret, words.encode(`nyx-server-care device v1\n${name}\n${key}`)))
  // Try it first, so that a wrong code doesn't take away a key that works.
  await db.setCache(`${KEY}-try`, { key: pair.privateKey })
  const canKeep = await db.getCache(`${KEY}-try`) !== undefined
  await db.dropCache(`${KEY}-try`)
  if (!canKeep) throw new Error('This browser keeps nothing, so it can\'t be connected. Private windows are like that.')
  const { device } = await call('/api/server-care/device', { name, key, proof })
  await db.setCache(KEY, { id: device, key: pair.privateKey })
  await navigator.storage?.persist?.().catch(() => undefined)
}

/** Sign the words of a step, as they stand on the screen. @param {string} detail */
export async function signYes(detail) {
  const mine = await db.getCache(KEY)
  if (mine === undefined) throw new Error('This device isn\'t connected with your server yet. Go to Settings, then Her server.')
  // With the time, so that nobody can keep this yes for later.
  const at = Math.floor(Date.now() / 1000)
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, mine.key, words.encode(`nyx-server-care yes v1\n${at}\n${detail}`))
  return JSON.stringify({ device: mine.id, at, signature: base64(signature) })
}

/** @param {() => boolean} isClosed */
export function serverPage(isClosed) {
  const body = h('div.stack')
  const command = (/** @type {string} */ line) => h('div.code', {}, h('pre', {}, h('code', {}, line)))
  async function connectHere() {
    const name = kindOfDevice()
    const done = await ask({
      title: 'Connect this device',
      about: 'On your server, run nyx server-care device. It shows a code that works for 15 minutes.',
      fields: [h('div', {}, h('label', { for: 'care-code' }, 'Code from the server'), h('input', { id: 'care-code', type: 'text', name: 'code', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'ABCD-EFGH-JKLM-NPQR', required: true }))],
      action: 'Connect',
      submit: form => connect(String(form.get('code')), name),
    })
    if (done) { toast('Connected. This device can say yes now.'); await refresh() }
  }
  /** @param {any} data */
  async function show(data) {
    const mine = await db.getCache(KEY)
    if (isClosed()) return
    if (data.state === 'none') { body.replaceChildren(group('', nothing('She doesn\'t run on a server that she could look after.'))); return }
    if (data.state !== 'on') {
      body.replaceChildren(group('', [row({ title: 'Off', sub: data.state === 'off' ? 'She can\'t see or change anything on the server itself.' : data.problem })]),
        h('section.group', {}, h('div.label', {}, h('h2', {}, 'Turn it on')), h('p.note', {}, 'Only you can do that, on the server. Sign in there with SSH and run this. It says what she could do then, and asks you.'), command('nyx server-care on')))
      return
    }
    const isConnected = data.devices.some((/** @type {any} */ device) => device.id === mine?.id)
    body.replaceChildren(
      group('', [
        row({ title: 'On', value: data.server }),
        isConnected ? row({ title: 'This device can say yes', sub: 'Every change shows you exactly what will happen first.' }) : row({ title: 'Connect this device', sub: 'So that you can say yes to changes here', onclick: connectHere }),
      ], { note: 'Ask her how the server is, or to install updates, restart a service, clean up the disk, update herself, make a backup or restart the server. SSH, the firewall, users and keys she can only look at, or not at all.' }),
      data.devices.length === 0 ? '' : group('Devices that can say yes', data.devices.map((/** @type {any} */ device) => row({ title: device.name, lead: 'devices', sub: device.id === mine?.id ? 'This device' : `Since ${when(device.added * 1000)}` })), { note: 'To remove one, run nyx server-care devices on the server. Signing out here forgets the key of this device.' }),
      h('section.group', {}, h('div.label', {}, h('h2', {}, 'On the server')), h('p.note', {}, 'What she did there, and how to turn it off:'), command('nyx server-care log\nnyx server-care off')),
    )
  }
  async function refresh() {
    let shown = false
    await load('/api/server-care', (data, fresh) => { if (!isClosed() && (fresh || !shown)) { shown = true; void show(data) } }).catch(say)
  }
  void refresh()
  return [body]
}
