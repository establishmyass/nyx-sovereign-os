/** The Devices screen: this device, the others, alerts and the sign-in. */

import { OfflineError, act, call, leave, load } from './api.js'
import { desktopSection } from './desktop.js'
import { ask, h, icon, iconButton, toast, when } from './dom.js'
import { getLangMode, setLangMode, t } from './i18n.js'
import { copy } from './markdown.js'

const showSize = (/** @type {number} */ size) => size < 1e6 ? `${Math.max(1, Math.round(size / 1000))} KB` : `${(size / 1e6).toFixed(1)} MB`
const say = (/** @type {unknown} */ error) => toast(error instanceof Error ? error.message : String(error))

/** The browser offers the installation once, maybe before this screen is open. @type {any} */
let offer
addEventListener('beforeinstallprompt', (event) => { event.preventDefault(); offer = event; dispatchEvent(new Event('nyx:install')) })
addEventListener('appinstalled', () => { offer = undefined; dispatchEvent(new Event('nyx:install')) })

const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.userAgent.includes('NyxDesktop')
const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && !navigator.userAgent.includes('NyxDesktop')

const passwordFields = () => [
  h('input', { type: 'text', name: 'username', value: 'owner', autocomplete: 'username', hidden: true }),
  h('label', { for: 'ask-password' }, 'Your password'),
  h('input', { id: 'ask-password', type: 'password', name: 'password', autocomplete: 'current-password', required: true }),
  h('label', { for: 'ask-code' }, 'Code from your authenticator app'),
  h('input', { id: 'ask-code', type: 'text', name: 'code', autocomplete: 'one-time-code', inputmode: 'numeric', required: true }),
]
const proof = (/** @type {FormData} */ form) => ({ password: form.get('password'), code: form.get('code') })

export function devicesScreen() {
  let closed = false
  const list = h('div.card')
  const alerts = h('div.item')
  const install = h('div.item')
  const codes = h('small')
  const computers = h('div.card')
  const backup = h('div.card')
  const address = h('section', { hidden: true })

  /** @param {any} data */
  function show(data) {
    codes.textContent = t(`${data.recoveryCodesLeft} left`)
    const sorted = [...data.devices].sort((a, b) => Number(b.id === data.currentId) - Number(a.id === data.currentId) || b.lastSeenAt - a.lastSeenAt)
    list.replaceChildren(...sorted.map(device => h('div.item', {}, icon('devices'), h('div.main', {}, h('b', {}, device.name),
      h('small', {}, device.id === data.currentId ? 'This device' : `Last used ${when(device.lastSeenAt)}${device.lastIp ? ` from ${device.lastIp}` : ''}`)),
    iconButton('edit', `Rename ${device.name}`, async () => {
      const done = await ask({ title: 'Rename this device', fields: [h('input', { type: 'text', name: 'name', value: device.name, maxlength: 60, 'aria-label': 'Name' })], action: 'Save', submit: form => call('/api/auth/devices/rename', { id: device.id, name: form.get('name') }) })
      if (done) await refresh()
    }),
    device.id === data.currentId ? '' : iconButton('trash', `Remove ${device.name}`, async () => {
      const done = await ask({ title: `Remove ${device.name}?`, about: 'It is signed out right away. To use Nyx there again, you sign in again.', action: 'Remove', danger: true, submit: () => call('/api/auth/devices/remove', { id: device.id }) })
      if (done) await refresh()
    }))))
  }

  async function refresh() {
    try {
      await load('/api/auth/devices', data => { if (!closed) show(data) })
    } catch (error) {
      if (closed) return
      if (error instanceof OfflineError) list.replaceChildren(h('p.none', {}, 'Your devices need a connection the first time.'))
      else await leave()
    }
  }

  async function showComputers() {
    const { computers: all } = await call('/api/computers').catch(() => ({ computers: [] }))
    if (closed) return
    computers.replaceChildren(...all.map((/** @type {any} */ pc) => h('div.item', {}, icon('devices'), h('div.main', {}, h('b', {}, pc.name),
      h('small', {}, [pc.isOnline ? 'Connected' : `Last seen ${when(pc.lastSeenAt)}`, pc.models.length > 0 ? `runs ${pc.models.slice(0, 2).join(', ')}` : '', pc.sharesScreen ? 'shares its screen' : ''].filter(Boolean).join(' · '))),
    iconButton('trash', `Remove ${pc.name}`, async () => {
      const done = await ask({ title: `Remove ${pc.name}?`, about: 'Nyx forgets its key at once. To use it again, connect it again.', action: 'Remove', danger: true, submit: () => call('/api/computers/remove', { id: pc.id }) })
      if (done) await showComputers()
    }))), row('Connect a computer', 'For an AI model at home, or to show her your screen', 'Connect', connectComputer))
  }

  /** Where her server answers, for the phone. */
  async function showAddress() {
    const data = await call('/api/address').catch(() => undefined)
    if (closed || data === undefined || (!data.canChange && data.url === '')) return
    const result = h('small', { role: 'status' })
    const change = async () => {
      const done = await ask({
        title: 'Her address',
        about: 'The domain needs an A record with your server\'s IP address, and the server needs ports 80 and 443 open. Nyx then gets the certificate by herself. Leave it empty to remove the address.',
        fields: [h('input', { type: 'text', name: 'domain', inputmode: 'url', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', placeholder: 'nyx.example.com', value: data.domain, 'aria-label': 'Domain' })],
        action: 'Save',
        submit: form => call('/api/address', { domain: form.get('domain') }),
      })
      if (done) await showAddress()
    }
    const test = async (/** @type {any} */ event) => {
      const button = event.currentTarget
      button.disabled = true
      result.textContent = 'Trying it. The first time takes up to half a minute…'
      try {
        // Right after the domain changed, the server opens her ports, and then the connection breaks off for a moment.
        const again = (/** @type {unknown} */ error) => {
          if (!(error instanceof OfflineError)) throw error
          return new Promise((done) => { setTimeout(done, 4000) }).then(() => call('/api/address/test', {}))
        }
        const answer = await call('/api/address/test', {}).catch(again).catch(again)
        result.textContent = answer.works ? 'It works. Open it on your phone and sign in there.' : answer.reason
      } catch (error) {
        result.textContent = error instanceof Error ? error.message : String(error)
      }
      button.disabled = false
    }
    address.hidden = false
    address.replaceChildren(h('h2', {}, 'Her address'), h('p.about', {}, 'With a domain of your own you reach her from everywhere, and can install the app on Android.'), h('div.card', {},
      h('div.item', {}, h('div.main', {}, h('b', {}, data.domain === '' && data.canChange ? 'No domain yet' : data.url), h('small', {}, data.domain !== '' ? 'Your domain' : data.canChange ? `You reach her at ${data.url}` : 'Set on the server')),
        data.canChange ? h('button.small', { type: 'button', onclick: change }, data.domain === '' ? 'Set a domain' : 'Change') : ''),
      data.domain === '' ? '' : h('div.item', {}, h('div.main', {}, h('b', {}, 'Test the address'), result), h('button.small', { type: 'button', onclick: test }, 'Test'))))
  }

  async function showAlerts() {
    const text = (/** @type {string} */ about) => h('div.main', {}, h('b', {}, 'Alerts on this device'), h('small', {}, about))
    if (!canPush()) {
      alerts.replaceChildren(text(navigator.userAgent.includes('NyxDesktop') ? 'The desktop app shows them while it runs.' : 'This browser has none. On an iPhone, add Nyx to the Home Screen first.'))
      return
    }
    const registration = await navigator.serviceWorker.getRegistration()
    const current = await registration?.pushManager.getSubscription()
    if (Notification.permission === 'denied') {
      alerts.replaceChildren(text('Blocked in the browser\'s site settings. Allow notifications there first.'))
    } else if (current) {
      alerts.replaceChildren(text('On. She asks you here when something needs your yes.'),
        h('button.small', { type: 'button', onclick: () => call('/api/push/test', {}).then(({ sent }) => toast(sent === 0 ? 'The alert could not be sent.' : 'An alert is on its way.'), say) }, 'Test'),
        h('button.small', { type: 'button', onclick: async () => {
          try {
            await fetch(`/api/push/subscribe?endpoint=${encodeURIComponent(current.endpoint)}`, { method: 'DELETE' })
            await current.unsubscribe()
          } catch (error) { say(error) }
          await showAlerts()
        } }, 'Turn off'))
    } else {
      alerts.replaceChildren(text('Off. Turn them on to approve steps from anywhere.'), h('button.small.primary', { type: 'button', onclick: async () => {
        try {
          if (await Notification.requestPermission() !== 'granted') { await showAlerts(); return }
          const { publicKey } = await call('/api/push/vapid-public-key')
          const ready = await navigator.serviceWorker.ready
          const subscription = await ready.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })
          await call('/api/push/subscribe', subscription.toJSON())
        } catch (error) { say(error) }
        await showAlerts()
      } }, 'Turn on'))
    }
  }

  function showInstall() {
    install.hidden = isInstalled()
    install.replaceChildren(h('div.main', {}, h('b', {}, 'Install the app'), h('small', {}, offer === undefined ? 'Open your browser\'s menu and choose "Install app" or "Add to Home screen".' : 'It gets its own icon and window, and opens without a connection.')),
      offer === undefined ? '' : h('button.small.primary', { type: 'button', onclick: () => offer?.prompt() }, 'Install'))
  }

  const setTheme = (/** @type {string} */ theme) => {
    if (theme === '') { localStorage.removeItem('nyx.theme'); delete document.documentElement.dataset.theme }
    else { localStorage.setItem('nyx.theme', theme); document.documentElement.dataset.theme = theme }
    for (const button of themes.children) button.setAttribute('aria-pressed', String(button.dataset.value === theme))
  }
  const themes = h('div.choice', { role: 'group', 'aria-label': 'Colors' }, [['', 'Device'], ['dark', 'Dark'], ['light', 'Light']].map(([value = '', label]) => h('button', { type: 'button', data: { value }, 'aria-pressed': String((localStorage.getItem('nyx.theme') ?? '') === value), onclick: () => setTheme(value) }, label)))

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
      fields: [...passwordFields(), h('label', { for: 'ask-new' }, 'New password, at least 12 characters'), h('input', { id: 'ask-new', type: 'password', name: 'newPassword', autocomplete: 'new-password', required: true })],
      action: 'Change it',
      submit: async form => { removed = (await call('/api/auth/password', { ...proof(form), newPassword: form.get('newPassword') })).otherDevicesRemoved },
    })
    if (!done) return
    toast(removed === 0 ? 'Your password is changed.' : `Your password is changed, and ${removed} other ${removed === 1 ? 'device is' : 'devices are'} signed out.`)
    await refresh()
  }

  async function newCodes() {
    /** @type {string[]} */
    let recoveryCodes = []
    const done = await ask({ title: 'Make new recovery codes', about: 'The old ones stop working.', fields: passwordFields(), action: 'Make new ones', submit: async (form) => { ({ recoveryCodes } = await call('/api/auth/recovery-codes', proof(form))) } })
    if (!done) return
    await showCodes(recoveryCodes)
    await refresh()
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
        h('label', { for: 'ask-first' }, 'The code that the new app shows'),
        h('input', { id: 'ask-first', type: 'text', name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', required: true }),
      ],
      action: 'Finish',
      submit: form => call('/api/auth/authenticator/finish', { draftId: next.draftId, code: form.get('code') }),
    })
    if (done) toast('The new app is set. The old one no longer works.')
  }

  async function showBackup() {
    const data = await call('/api/backup').catch(() => undefined)
    if (closed || data === undefined) return
    backup.replaceChildren(h('div.item', {}, h('div.main', {}, h('b', {}, 'Every night on her server'),
      h('small', {}, data.last === undefined ? 'The first one comes tonight.' : `Last: ${when(data.last.at)}, ${showSize(data.last.size)}. She keeps the last seven.`),
      data.problem === '' ? '' : h('small.bad', {}, `It doesn't work right now. ${data.problem}`))),
    row('A copy for you', 'Keep it somewhere else, in case the server breaks', 'Save a copy', saveCopy))
  }

  async function saveCopy() {
    /** @type {any} */
    let made
    const done = await ask({
      title: 'Save a copy',
      about: 'It holds everything: chats, memory, keys, plans, pages and files. It opens only with the passphrase that you choose here, so write that down. Nobody can find it out for you.',
      fields: [h('label', { for: 'ask-passphrase' }, 'New passphrase, at least 12 characters'), h('input', { id: 'ask-passphrase', type: 'password', name: 'passphrase', autocomplete: 'new-password', minlength: 12, required: true }),
        h('label', { for: 'ask-again' }, 'The same again'), h('input', { id: 'ask-again', type: 'password', name: 'again', autocomplete: 'new-password', required: true }), ...passwordFields()],
      action: 'Make the copy',
      submit: async (form) => {
        if (form.get('passphrase') !== form.get('again')) throw new Error('The two passphrases are not the same.')
        made = await call('/api/backup/copy', { ...proof(form), passphrase: form.get('passphrase') })
      },
    })
    if (!done) return
    const link = h('a.button', { href: `/api/backup/copy?id=${encodeURIComponent(made.id)}`, download: '' }, `Save the file, ${showSize(made.size)}`)
    await ask({ title: 'Your copy is ready', about: 'To bring it back on a server: nyx restore, and the name of the file.', fields: [link, made.leftOut === 0 ? '' : h('small', {}, `${made.leftOut} files in her workspace were too large or could not be read, so they are not in it.`)], action: 'Done', cancel: null, submit: () => undefined })
  }

  async function signOut() {
    const done = await ask({ title: 'Sign out here?', about: 'The chats kept on this device for reading offline are deleted. Everything stays on your server.', action: 'Sign out', submit: async () => {
      const registration = await navigator.serviceWorker?.getRegistration()
      const subscription = await registration?.pushManager?.getSubscription()
      await subscription?.unsubscribe()
      await call('/api/auth/sign-out', {})
    } })
    if (done) { sessionStorage.clear(); await leave() }
  }

  async function connectComputer() {
    try {
      const { result } = await act('mesh.createPairCode', {})
      await ask({
        title: 'Connect a computer',
        about: 'Then she can use an AI model that runs there and, if you start it that way, see the screen. Run this on that computer within 10 minutes, in the folder with her code. It then says how to go on.',
        fields: [h('div.code', {}, h('pre', {}, h('code', {}, `pnpm nyx pair ${location.origin} ${result.code}`)))],
        action: 'Done',
        cancel: null,
        submit: () => undefined,
      })
      await showComputers()
    } catch (error) { say(error) }
  }

  const langMode = getLangMode()
  const languages = h('div.choice', { role: 'group', 'aria-label': 'Language' }, [['auto', 'Auto'], ['zh', '中文'], ['en', 'English']].map(([value = 'auto', label]) => h('button', { type: 'button', data: { value }, 'aria-pressed': String(langMode === value), onclick: () => setLangMode(/** @type {'auto' | 'zh' | 'en'} */ (value)) }, label)))

  const row = (/** @type {string} */ title, /** @type {unknown} */ about, /** @type {string} */ action, /** @type {() => unknown} */ run) => h('div.item', {}, h('div.main', {}, h('b', {}, title), typeof about === 'string' ? h('small', {}, about) : about), h('button.small', { type: 'button', onclick: run }, action))
  const el = h('div.scroll', {}, h('div.page', {},
    h('header', {}, h('h1', {}, 'Devices')),
    h('section', {}, h('h2', {}, 'This device'), h('div.card', {}, install, alerts,
      h('div.item.stack', {}, h('div.main', {}, h('b', {}, 'Colors')), themes),
      h('div.item.stack', {}, h('div.main', {}, h('b', {}, 'Language')), languages))),
    desktopSection(),
    h('section', {}, h('h2', {}, 'Signed in'), h('p.about', {}, 'Remove a device that you lost or no longer use.'), list),
    h('section', {}, h('h2', {}, 'Sign-in'), h('div.card', {},
      row('Password', 'Changing it signs out your other devices', 'Change', changePassword),
      row('Authenticator app', 'Move the codes to a new phone', 'Move', newAuthenticator),
      row('Recovery codes', codes, 'New codes', newCodes))),
    h('section', {}, h('h2', {}, 'Backups'), backup),
    h('section', {}, h('h2', {}, 'Your computers'), computers),
    address,
    h('section', {}, h('h2', {}, 'More'), h('div.card', {},
      h('a.item', { href: '/cockpit' }, h('div.main', {}, h('b', {}, 'Open the advanced view'), h('small', {}, 'View full cockpit with all 29 providers, plugins and logs')), icon('arrow')))),
    h('div', {}, h('button.danger', { type: 'button', onclick: signOut }, 'Sign out')),
  ))
  addEventListener('nyx:install', showInstall)
  showInstall()
  void showAlerts()
  void refresh()
  void showComputers()
  void showBackup()
  void showAddress()
  return { el, close() { closed = true; removeEventListener('nyx:install', showInstall) } }
}
