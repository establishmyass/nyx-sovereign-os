/**
 * The owner's yes to changes on the server. This device keeps a key that nobody can copy out of the browser. It is
 * connected once, with a code from the server. After that it signs the exact words of a step when the owner says yes,
 * and the server does nothing without that.
 */

import { call, callPatiently, db } from './api.js'
import { ask, h, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, row } from './parts.js'

// Signing is also used without a running UI. Do not initialize chat listeners until a draft is requested.
/** @param {string} text */
const startChat = (text) => import('./home.js').then(app => app.startChat(text)).catch(say)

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
  if (crypto.subtle === undefined) throw new Error('This needs a safe connection. Open Nyx over HTTPS.')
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
  if ((await db.getCache(KEY))?.id !== device) throw new Error('Could not save the device key. Remove this device on the server and pair again.')
  await navigator.storage?.persist?.().catch(() => undefined)
}

/** Sign the words of a step, as they stand on the screen. @param {string} detail */
export async function signYes(detail) {
  const mine = await db.getCache(KEY)
  if (mine === undefined) throw new Error('This device isn\'t connected with your server yet. Open Settings → Server.')
  // With the time, so that nobody can keep this yes for later.
  const at = Math.floor(Date.now() / 1000)
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, mine.key, words.encode(`nyx-server-care yes v1\n${at}\n${detail}`))
  return JSON.stringify({ device: mine.id, at, signature: base64(signature) })
}

/** @param {() => boolean} isClosed */
export function serverPage(isClosed) {
  const body = h('div.stack')
  const command = (/** @type {string} */ line) => h('div.code', {}, h('pre', {}, h('code', {}, line)),
    h('button', { type: 'button', onclick: async () => {
      try { await navigator.clipboard.writeText(line); toast('Copied') } catch { toast('Select and copy the command.') }
    } }, 'Copy'))
  const check = () => row({ title: 'Refresh status', lead: 'again', onclick: refresh })
  const overview = h('div.stack')
  const inspect = async (/** @type {any} */ event) => {
    const button = event.currentTarget
    button.disabled = true
    overview.replaceChildren(h('p.note', { role: 'status' }, 'Loading…'))
    try {
      const { overview: info } = await callPatiently('/api/server-care/overview', {})
      if (isClosed()) return
      overview.replaceChildren(group('Server status', [
        row({ title: 'System', value: info.system, sub: info.kernel }),
        row({ title: 'Load average', value: info.load.join(' · ') }),
        row({ title: 'Available memory', value: `${info.memory.free} / ${info.memory.size}` }),
        ...info.disks.map((/** @type {any} */ disk) => row({ title: disk.place, value: disk.used, sub: `${disk.free} / ${disk.size}` })),
        row({ title: 'Pending updates', value: String(info.updatesWaiting) }),
        row({ title: 'Failed services', value: String(info.failedServices.length) }),
        ...info.containers.map((/** @type {any} */ item) => row({ title: item.name, value: item.state })),
      ]))
    } catch (error) {
      overview.replaceChildren(h('p.bad', { role: 'alert' }, t(error instanceof Error ? error.message : String(error))))
    } finally { button.disabled = false }
  }
  async function connectHere() {
    const name = kindOfDevice()
    const done = await ask({
      title: 'Connect this device',
      about: 'Use the code from setup, or run nyx server-care device over SSH for a new 15-minute code.',
      fields: [h('div', {}, h('label', { for: 'care-code' }, 'Code from the server'), h('input', { id: 'care-code', type: 'text', name: 'code', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'ABCD-EFGH-JKLM-NPQR', required: true }))],
      action: 'Connect',
      submit: form => connect(String(form.get('code')), name),
    })
    if (done) { toast('Device paired.'); await refresh() }
  }
  /** @param {any} data */
  async function show(data) {
    const mine = await db.getCache(KEY)
    if (isClosed()) return
    if (data.state === 'none') { body.replaceChildren(group('', [nothing('Server management is unavailable on this deployment.'), check()])); return }
    if (data.state !== 'on') {
      body.replaceChildren(group('Server management', [row({ title: data.state === 'off' ? 'Off' : 'Unavailable', sub: data.problem })]),
        group('1. Enable over SSH', command('nyx server-care on'), { note: 'Review the allowed actions on the server. Keep the pairing code private.' }),
        group('2. Authorize this device', [row({ title: 'Refresh status', sub: 'Refresh after enabling management, then enter the 15-minute code.', onclick: refresh })]))
      return
    }
    const isConnected = data.devices.some((/** @type {any} */ device) => device.id === mine?.id)
    body.replaceChildren(
      group('Server management', [
        row({ title: 'On', value: data.server }),
        isConnected ? row({ title: 'Authorized for approvals', sub: 'Each change requires a separate confirmation.' }) : row({ title: 'Connect this device', sub: 'Enter the 15-minute pairing code', onclick: connectHere }),
        check(),
      ]),
      group('Maintenance', [
        row({ title: 'Check server status', lead: 'activity', onclick: inspect }),
        row({ title: 'Review pending approvals', lead: 'shield', href: '/activity' }),
        row({ title: 'Request backup', lead: 'save', onclick: () => startChat(t('Back up Nyx on the server and verify the result.')) }),
        row({ title: 'Check for system updates', lead: 'again', onclick: () => startChat(t('Check for server updates and tell me which ones are security fixes. Do not install anything.')) }),
      ], { note: 'Status is read directly. Backup and update requests open as drafts in chat.' }),
      overview,
      data.devices.length === 0 ? '' : group('Approval devices', data.devices.map((/** @type {any} */ device) => row({ title: device.name, lead: 'devices', sub: device.id === mine?.id ? 'This device' : `Since ${when(device.added * 1000)}` })), { note: 'Run nyx server-care devices over SSH to remove a device. Signing out clears this local key.' }),
      group('Management log', command('nyx server-care log')),
      group('Disable management', command('nyx server-care off')),
    )
  }
  let generation = 0
  async function refresh() {
    const request = ++generation
    try {
      const data = await call('/api/server-care')
      if (request === generation && !isClosed()) await show(data)
    } catch (error) {
      if (request === generation && !isClosed()) {
        body.replaceChildren(group('', [nothing('This needs a connection.'), check()]))
        say(error)
      }
    }
  }
  void refresh()
  return [body]
}
