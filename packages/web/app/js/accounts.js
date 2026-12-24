/** Connecting the owner's own mail and calendars. */

import { call } from './api.js'
import { ask, h, icon, toast } from './dom.js'

/** @param {string} href @param {string} words */
const link = (href, words) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, words)
/** @param {string} label @param {Record<string, unknown>} props */
const field = (label, props) => {
  const id = `account-${props.name}`
  return h('div', {}, h('label', { for: id }, label), h('input', { id, type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', ...props }))
}
const PASSWORD = { type: 'password', name: 'password', required: true }

/** @type {{ id: string, label: string, about: string, steps?: unknown[], fields: () => any[] }[]} */
const WAYS = [
  {
    id: 'gmail', label: 'Gmail', about: 'Mail. Add your Google calendar as a link.',
    steps: ['Turn on 2-Step Verification for your Google account.', h('span', {}, 'Make an app password at ', link('https://myaccount.google.com/apppasswords', 'Google'), '. Your normal password doesn\'t work here.')],
    fields: () => [field('Gmail address', { name: 'address', type: 'email', required: true }), field('App password', PASSWORD), field('Your name on mails', { name: 'name' })],
  },
  {
    id: 'outlook', label: 'Outlook', about: 'Mail. Takes a few more steps, because Microsoft asks for them.',
    steps: [
      h('span', {}, 'Microsoft lets only registered programs read mail. Register one for yourself at ', link('https://entra.microsoft.com', 'Microsoft Entra'), ', under App registrations. Any name works.'),
      'Allow accounts in any organization and personal Microsoft accounts.', 'Under Authentication, allow public client flows.', 'Copy the Application (client) ID to here.', 'In Outlook on the web, allow IMAP under Settings, Mail, Forwarding and IMAP.',
    ],
    fields: () => [field('Outlook address', { name: 'address', type: 'email', required: true }), field('Application ID', { name: 'client', required: true }), field('Your name on mails', { name: 'name' })],
  },
  {
    id: 'icloud', label: 'iCloud', about: 'Mail and calendar.',
    steps: [h('span', {}, 'Make an app-specific password at ', link('https://account.apple.com', 'Apple'), ', under Sign-In and Security.')],
    fields: () => [field('iCloud address', { name: 'address', type: 'email', required: true }), field('App-specific password', PASSWORD), field('Your name on mails', { name: 'name' })],
  },
  {
    id: 'yahoo', label: 'Yahoo', about: 'Mail and calendar.',
    steps: ['In your Yahoo account, under Security, make an app password.'],
    fields: () => [field('Yahoo address', { name: 'address', type: 'email', required: true }), field('App password', PASSWORD), field('Your name on mails', { name: 'name' })],
  },
  {
    id: 'fastmail', label: 'Fastmail', about: 'Mail and calendar.',
    steps: ['In Fastmail, under Settings, Privacy and Security, make an app password for mail and calendars.'],
    fields: () => [field('Fastmail address', { name: 'address', type: 'email', required: true }), field('App password', PASSWORD), field('Your name on mails', { name: 'name' })],
  },
  {
    id: 'other', label: 'Another provider', about: 'Any mail with IMAP, and calendars with CalDAV, such as Nextcloud.',
    fields: () => [
      field('Mail address', { name: 'address', type: 'email', required: true }), field('Password', PASSWORD), field('Your name on mails', { name: 'name' }),
      h('details', {}, h('summary', {}, 'Servers'), h('p', {}, 'Your provider\'s help pages name them. Empty means imap. and smtp. before your domain.'),
        field('Mail in (IMAP)', { name: 'imapHost', placeholder: 'imap.example.com' }), field('Mail out (SMTP)', { name: 'smtpHost', placeholder: 'smtp.example.com' }),
        field('User name', { name: 'user', placeholder: 'Your mail address' }), field('Calendar (CalDAV)', { name: 'caldav', placeholder: 'https://cloud.example.com/remote.php/dav' })),
    ],
  },
  {
    id: 'link', label: 'Calendar link', about: 'Any calendar that gives a private link. She can read it, but not add to it.',
    steps: ['Google: calendar settings, "Secret address in iCal format".', 'Outlook: Settings, Calendar, Shared calendars, publish it, then the ICS link.'],
    fields: () => [field('Name', { name: 'label', placeholder: 'Work' }), field('Link', { name: 'link', type: 'url', required: true })],
  },
]

/** Microsoft's own page takes the password. Here is only a code. @param {any} start */
function signInWithMicrosoft({ id, code, url }) {
  let isOpen = true
  const state = h('p', { role: 'status' }, 'Waiting for Microsoft…')
  const done = ask({
    title: 'Sign in with Microsoft',
    about: h('div', {}, h('p', {}, 'Open ', link(url, 'Microsoft\'s page'), ' and write this code there:'), h('p.big-code', {}, code), state),
    action: 'Close', cancel: null, submit: () => undefined,
  }).then(() => { isOpen = false })
  const look = async () => {
    while (isOpen) {
      await new Promise((resolve) => { setTimeout(resolve, 5000) })
      if (!isOpen) return
      const { account } = await call('/api/nyx/account/microsoft/finish', { id })
      if (account !== null) { state.textContent = 'It works. You can close this.'; return }
    }
  }
  look().catch((error) => { state.textContent = error instanceof Error ? error.message : String(error) })
  return done
}

/** @param {typeof WAYS[number]} way @param {() => unknown} refresh */
async function connect(way, refresh) {
  /** @type {any} */
  let microsoft
  const done = await ask({
    title: way.label,
    about: way.steps === undefined ? way.about : h('ol.steps', {}, way.steps.map(step => h('li', {}, step))),
    fields: way.fields(),
    action: 'Connect',
    submit: async (form) => {
      const values = Object.fromEntries(form.entries())
      if (way.id === 'outlook') microsoft = await call('/api/nyx/account/microsoft', values)
      else await call('/api/nyx/account', { ...values, provider: way.id })
    },
  })
  if (!done) return
  if (microsoft !== undefined) await signInWithMicrosoft(microsoft)
  else toast('Connected')
  await refresh()
}

/** @param {any} data @param {() => unknown} refresh */
export function accountsSection({ accounts }, refresh) {
  const add = async () => {
    /** @type {typeof WAYS[number] | undefined} */
    let chosen
    await ask({
      title: 'Connect an account',
      fields: [h('div.ways', {}, WAYS.map(way => h('button', { type: 'button', onclick: (/** @type {any} */ event) => { chosen = way; event.target.closest('dialog').close() } }, h('b', {}, way.label), h('small', {}, way.about))))],
      action: 'Close', cancel: null, submit: () => undefined,
    })
    if (chosen !== undefined) await connect(chosen, refresh)
  }
  const remove = async (/** @type {any} */ account) => {
    const done = await ask({ title: `Disconnect ${account.address || account.label}?`, about: 'She forgets the password. Your mail and events stay where they are.', action: 'Disconnect', danger: true, submit: () => call('/api/nyx/account/remove', { id: account.id }) })
    if (done) await refresh()
  }
  return h('section', { id: 'accounts' }, h('h2', {}, 'Mail and calendar'),
    h('p.about', {}, 'She reads them only when it helps you. Before she sends or adds anything, you see it and decide. What she reads goes to your AI model.'),
    h('div.card', {},
      accounts.map((/** @type {any} */ account) => h('div.item', {}, icon(account.hasMail ? 'mail' : 'calendar'),
        h('div.main', {}, h('b', {}, account.address || account.label), h('small', {}, account.problem || [account.hasMail ? 'Mail' : '', account.canAddEvents ? 'calendar' : account.hasCalendar ? 'calendar, only reading' : ''].filter(Boolean).join(' and ').replace(/^c/, 'C'))),
        h('button.small', { type: 'button', 'aria-label': `Disconnect ${account.address || account.label}`, onclick: () => remove(account) }, 'Disconnect'))),
      h('div.item', {}, h('div.main', {}, h('b', {}, accounts.length === 0 ? 'Nothing connected yet' : 'Another account'), h('small', {}, 'Gmail, Outlook, iCloud, Yahoo, Fastmail and others')), h('button.small.primary', { type: 'button', onclick: add }, 'Connect'))))
}
