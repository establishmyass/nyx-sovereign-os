/** What belongs to the device that shows the app: installing it, and the alerts on it. */

import { call } from './api.js'
import { h, say, toast } from './dom.js'
import { row, switchRow } from './parts.js'

/** The browser offers the installation once, maybe before this screen is open. @type {any} */
let offer
addEventListener('beforeinstallprompt', (event) => { event.preventDefault(); offer = event; dispatchEvent(new Event('nyx:install')) })
addEventListener('appinstalled', () => { offer = undefined; dispatchEvent(new Event('nyx:install')) })
const isDesktopApp = navigator.userAgent.includes('NyxDesktop')
/** The Android app has settings of its own, for what belongs to the phone. */
export const phoneApp = window.nyxAndroid
const isInstalled = () => matchMedia('(display-mode: standalone)').matches || isDesktopApp || phoneApp !== undefined
const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && !isDesktopApp

/** Alerts on this device. */
async function pushState() {
  if (!canPush()) return { isOn: false, why: isDesktopApp ? 'The desktop app shows them while it runs.' : 'This browser has none. On an iPhone, add Nyx to the Home Screen first.' }
  const registration = await navigator.serviceWorker.getRegistration()
  const current = await registration?.pushManager.getSubscription()
  if (Notification.permission === 'denied') return { isOn: false, why: 'Blocked in the browser\'s site settings. Allow notifications there first.' }
  const isOn = current && (await call('/api/push/status', { endpoint: current.endpoint })).active === true
  return { isOn: Boolean(isOn), current }
}

/** @param {boolean} on */
async function setPush(on) {
  const { current, why } = await pushState()
  if (why !== undefined) throw new Error(why)
  if (!on) {
    if (current) {
      await call('/api/push/unsubscribe', { endpoint: current.endpoint })
      await current.unsubscribe()
    }
    return
  }
  if (await Notification.requestPermission() !== 'granted') throw new Error('Your browser didn\'t allow alerts.')
  const { publicKey } = await call('/api/push/vapid-public-key')
  const ready = await navigator.serviceWorker.ready
  const subscription = await ready.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })
  await call('/api/push/subscribe', subscription.toJSON())
  toast('Get notifications for approval requests.')
}

/** The line that installs the app, or says how. It is gone once the app is installed. */
export function installRow() {
  const el = h('div')
  const show = () => {
    el.replaceChildren(isInstalled() ? '' : row({ title: 'Install the app', sub: offer === undefined ? 'Open your browser\'s menu and choose "Install app" or "Add to Home screen".' : 'It gets its own icon and window, and opens without a connection.', ...offer === undefined ? {} : { onclick: () => offer?.prompt() } }))
  }
  show()
  addEventListener('nyx:install', show)
  return { el, close() { removeEventListener('nyx:install', show) } }
}

/** The switch for alerts on this device, and a test of them. @param {() => boolean} isClosed */
export function alertRows(isClosed) {
  const el = h('div')
  const show = async () => {
    if (phoneApp !== undefined) {
      el.replaceChildren(row({ title: 'This app', sub: 'Alerts on this phone, and which server it uses', onclick: () => phoneApp.postMessage('{"do":"settings"}') }))
      return
    }
    const { isOn, why } = await pushState()
    if (isClosed()) return
    el.replaceChildren(why === undefined
      ? switchRow({ title: 'Alerts on this device', sub: 'The maker of your browser passes them on. They are locked, so only this device can read them.', on: isOn, change: async (on) => { try { await setPush(on) } finally { await show() } } })
      : row({ title: 'Alerts on this device', sub: why }), isOn ? row({ title: 'Send a test alert', onclick: () => call('/api/push/test', {}).then(({ sent }) => toast(sent === 0 ? 'The alert could not be sent.' : 'An alert is on its way.'), say) }) : '')
  }
  void show().catch(error => { if (!isClosed()) say(error) })
  return { el }
}
