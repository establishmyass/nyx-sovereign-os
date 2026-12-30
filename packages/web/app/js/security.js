/** The sign-in, the signed-in devices, and copies of everything. */

import { OfflineError, call, leave, load } from './api.js'
import { ask, chooseFrom, h, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import { copy } from './markdown.js'
import { group, nothing, row } from './parts.js'

const showSize = (/** @type {number} */ size) => size < 1e6 ? `${Math.max(1, Math.round(size / 1000))} KB` : `${(size / 1e6).toFixed(1)} MB`

const passwordFields = () => [
  h('input', { type: 'text', name: 'username', value: 'owner', autocomplete: 'username', hidden: true }),
  h('div', {}, h('label', { for: 'ask-password' }, 'Your password'), h('input', { id: 'ask-password', type: 'password', name: 'password', autocomplete: 'current-password', required: true })),
  h('div', {}, h('label', { for: 'ask-code' }, 'Code from your authenticator app'), h('input', { id: 'ask-code', type: 'text', name: 'code', autocomplete: 'one-time-code', inputmode: 'numeric', required: true })),
]
const proof = (/** @type {FormData} */ form) => ({ password: form.get('password'), code: form.get('code') })

const showCodes = (/** @type {string[]} */ recoveryCodes) => ask({
  title: 'Your new recovery codes',
  about: 'Each one works once, when you don\'t have your phone. The old ones no longer work. Keep these somewhere safe.',
  fields: [h('ul.codes', {}, recoveryCodes.map(code => h('li', {}, code))), h('button', { type: 'button', onclick: () => copy(recoveryCodes.join('\n')) }, 'Copy')],
  action: 'I saved them',
  cancel: null,
  submit: () => undefined,
})

async function changePassword() {
  let removed = 0
  const done = await ask({
    title: 'Change your password',
    about: 'All your other devices are signed out.',
    fields: [...passwordFields(), h('div', {}, h('label', { for: 'ask-new' }, 'New password, at least 10 characters'), h('input', { id: 'ask-new', type: 'password', name: 'newPassword', autocomplete: 'new-password', required: true }))],
    action: 'Change it',
    submit: async form => { removed = (await call('/api/auth/password', { ...proof(form), newPassword: form.get('newPassword') })).otherDevicesRemoved },
  })
  if (done) toast(removed === 0 ? 'Your password is changed.' : `Your password is changed, and ${removed} other ${removed === 1 ? 'device is' : 'devices are'} signed out.`)
}

async function newCodes() {
  /** @type {string[]} */
  let recoveryCodes = []
  const done = await ask({ title: 'Make new recovery codes', about: 'The old ones stop working.', fields: passwordFields(), action: 'Make new ones', submit: async (form) => { ({ recoveryCodes } = await call('/api/auth/recovery-codes', proof(form))) } })
  if (done) await showCodes(recoveryCodes)
}

async function newAuthenticator() {
  /** @type {any} */
  let next
  const started = await ask({ title: 'Move to another authenticator app', about: 'You can use a recovery code if you no longer have the old app.', fields: passwordFields(), action: 'Continue', submit: async (form) => { next = await call('/api/auth/authenticator/start', proof(form)) } })
  if (!started) return
  const done = await ask({
    title: 'Scan this with the new app',
    fields: [
      h('img.qr', { src: `data:image/svg+xml,${encodeURIComponent(next.qrSvg)}`, alt: 'QR code for your authenticator app' }),
      h('p', {}, 'Or type this key: ', h('code', {}, next.secret.match(/.{1,4}/g).join(' '))),
      h('div', {}, h('label', { for: 'ask-first' }, 'The code that the new app shows'), h('input', { id: 'ask-first', type: 'text', name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', required: true })),
    ],
    action: 'Finish',
    submit: form => call('/api/auth/authenticator/finish', { draftId: next.draftId, code: form.get('code') }),
  })
  if (done) toast('The new app is set. The old one no longer works.')
}

/** @param {() => boolean} isClosed */
export function signInPage(isClosed) {
  const codes = h('small')
  void load('/api/auth/devices', (data) => { if (!isClosed()) codes.textContent = t(`${data.recoveryCodesLeft} left`) }).catch(() => undefined)
  return [group('', [
    row({ title: 'Password', sub: 'Changing it signs out your other devices', onclick: changePassword }),
    row({ title: 'Authenticator app', sub: 'Move the codes to a new phone', onclick: newAuthenticator }),
    row({ title: 'Recovery codes', sub: codes, onclick: newCodes }),
  ], { note: 'Every device needs both: your password, and a code from your phone.' })]
}

/** @param {() => boolean} isClosed */
export function devicesPage(isClosed) {
  const list = h('div.card')
  const refresh = async () => {
    try {
      await load('/api/auth/devices', (data) => {
        if (isClosed()) return
        const sorted = [...data.devices].sort((a, b) => Number(b.id === data.currentId) - Number(a.id === data.currentId) || b.lastSeenAt - a.lastSeenAt)
        list.replaceChildren(...sorted.map(device => row({
          title: device.name, lead: 'devices',
          sub: device.id === data.currentId ? 'This device' : `Last used ${when(device.lastSeenAt)}${device.lastIp ? ` from ${device.lastIp}` : ''}`,
          label: `More about ${device.name}`,
          onclick: () => chooseFrom({ title: device.name, options: [
            ['edit', 'Rename', async () => {
              if (await ask({ title: 'Rename this device', fields: [h('input', { type: 'text', name: 'name', value: device.name, maxlength: 60, 'aria-label': 'Name' })], action: 'Save', submit: form => call('/api/auth/devices/rename', { id: device.id, name: form.get('name') }) })) await refresh()
            }],
            device.id === data.currentId ? undefined : ['trash', 'Remove', async () => {
              if (await ask({ title: `Remove ${device.name}?`, about: 'It is signed out right away. To use Nyx there again, you sign in again.', action: 'Remove', danger: true, submit: () => call('/api/auth/devices/remove', { id: device.id }) })) await refresh()
            }, { danger: true }],
          ] }),
        })))
      })
    } catch (error) {
      if (isClosed()) return
      if (error instanceof OfflineError) list.replaceChildren(nothing('Your devices need a connection the first time.'))
      else {
        list.replaceChildren(row({ title: 'Could not load devices', sub: 'Try again', onclick: () => { void refresh() } }))
        say(error)
      }
    }
  }
  void refresh()
  return [h('section.group', {}, list, h('p.note', {}, 'Remove a device that you lost or no longer use.'))]
}

/** @param {() => boolean} isClosed */
export function backupPage(isClosed) {
  const card = h('div.card')
  let isWithoutFolder = false
  async function show() {
    const data = await call('/api/backup').catch(() => undefined)
    if (isClosed()) return
    if (data === undefined) { card.replaceChildren(nothing('This needs a connection.')); return }
    ;({ isWithoutFolder } = data)
    card.replaceChildren(
      row({ title: 'Nightly on the server', sub: h('small', {}, data.last === undefined ? 'The first one comes tonight.' : `Last: ${when(data.last.at)}, ${showSize(data.last.size)}. Nyx keeps the last seven.`, data.problem === '' ? '' : h('span.bad', {}, ` It doesn't work right now. ${data.problem}`)) }),
      row({ title: 'Save a copy', sub: 'Keep it somewhere else, in case the server breaks', onclick: saveCopy }))
  }
  async function saveCopy() {
    /** @type {any} */
    let made
    const done = await ask({
      title: 'Save a copy',
      about: isWithoutFolder ? 'It holds chats, memory, keys, plans and pages. Not in it are the files in the workspace folder, because that is one of yours, attachments that stand only in a chat, and programs that Nyx installed. It opens only with the passphrase that you choose here, so write that down. Nobody can find it out for you.' : 'It holds chats, memory, keys, plans, pages and the files in the workspace. Not in it are attachments that stand only in a chat, programs that Nyx installed, and the sign-ins in the browser. It opens only with the passphrase that you choose here, so write that down. Nobody can find it out for you.',
      fields: [h('div', {}, h('label', { for: 'ask-passphrase' }, 'New passphrase, at least 12 characters'), h('input', { id: 'ask-passphrase', type: 'password', name: 'passphrase', autocomplete: 'new-password', minlength: 12, required: true })),
        h('div', {}, h('label', { for: 'ask-again' }, 'The same again'), h('input', { id: 'ask-again', type: 'password', name: 'again', autocomplete: 'new-password', required: true })), ...passwordFields()],
      action: 'Make the copy',
      submit: async (form) => {
        if (form.get('passphrase') !== form.get('again')) throw new Error('The two passphrases are not the same.')
        made = await call('/api/backup/copy', { ...proof(form), passphrase: form.get('passphrase') })
      },
    })
    if (!done) return
    const link = h('a.button.primary', { href: `/api/backup/copy?id=${encodeURIComponent(made.id)}`, download: '' }, `Save the file, ${showSize(made.size)}`)
    await ask({ title: 'Your copy is ready', about: 'To bring it back on a server: nyx restore, and the name of the file.', fields: [link, made.leftOut === 0 ? '' : h('small', {}, `${made.leftOut} files in the workspace were too large or could not be read, so they are not in it.`)], action: 'Done', cancel: null, submit: () => undefined })
  }
  void show()
  return [h('section.group', {}, card)]
}

export async function signOut() {
  const done = await ask({ title: 'Sign out here?', about: 'Signing out deletes offline chats and unsent messages on this device. Sent messages stay on your server.', action: 'Sign out', submit: async () => {
    // Broken or revoked browser notification permissions cannot prevent a sign-out.
    const clearAlerts = async () => {
      const registration = await navigator.serviceWorker?.getRegistration()
      const subscription = await registration?.pushManager?.getSubscription()
      if (subscription) {
        await Promise.allSettled([subscription.unsubscribe(), call('/api/push/unsubscribe', { endpoint: subscription.endpoint })])
      }
    }
    await Promise.race([clearAlerts().catch(() => undefined), new Promise(done => setTimeout(done, 1500))])
    await call('/api/auth/sign-out', {})
  } })
  if (done) await leave(true, true).catch(say)
}
