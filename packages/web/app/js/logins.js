/** The owner's sign-ins for websites, which she fills in without seeing them. */

import { helperOf } from './chats.js'
import { call } from './api.js'
import { ask, chooseFrom, h, say, toast } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, row, secretField } from './parts.js'

/** @typedef {{ id: string, site: string, alsoAt: string[], user: string, hasCode: boolean, isHers: boolean, savedAt: number }} Login */

/** @param {string} id @param {string} label @param {any} input @param {string} [about] */
const field = (id, label, input, about) => h('div', {}, h('label', { for: id }, label), input, about === undefined ? '' : h('small', {}, about))

/** @param {() => boolean} isClosed */
export function loginsPage(isClosed) {
  const bot = new URLSearchParams(location.search).get('bot') ?? ''
  const body = h('div.stack', {}, nothing('Looking…'))

  /** @param {Login} [login] the one to change, or none for a new one */
  const write = async (login) => {
    const done = await ask({
      title: login === undefined ? 'Add a sign-in' : `Change ${login.site}`,
      fields: [
        field('login-site', 'Website', h('input', { id: 'login-site', type: 'text', name: 'site', required: true, inputmode: 'url', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', placeholder: 'github.com', value: login?.site ?? '' })),
        field('login-user', 'User name or mail address', h('input', { id: 'login-user', type: 'text', name: 'user', maxlength: 200, autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', value: login?.user ?? '' })),
        field('login-password', login === undefined ? 'Password' : 'New password, or empty to keep the one from before', secretField({ id: 'login-password', name: 'password', required: login === undefined, maxlength: 500 }).el),
        field('login-code', login?.hasCode ? 'New key of the authenticator app, or empty to keep the one from before' : 'Key of the authenticator app (optional)', secretField({ id: 'login-code', name: 'code' }).el,
          'This is the long key that a site shows beside the QR code. With it Nyx can type the six digits Nyx.'),
        login?.hasCode ? h('label.check', {}, h('input', { type: 'checkbox', name: 'noCode' }), h('span', {}, 'Forget the key of the authenticator app')) : '',
      ],
      action: 'Save',
      submit: async (form) => {
        const site = String(form.get('site'))
        const code = String(form.get('code')).trim()
        // The key belongs to the site that it was made for.
        const isOver = form.has('noCode')
        show(await call('/api/logins/save', { bot, ...(login === undefined ? {} : { id: login.id }), site, user: form.get('user'), password: form.get('password'), ...(code !== '' ? { code } : isOver ? { code: '' } : {}) }))
      },
    })
    if (done) toast('Saved')
  }
  /** @param {Login} login */
  const remove = login => ask({
    title: `Remove ${login.site}?`,
    about: login.isHers ? 'Nyx generated this password, and nobody else knows it. Without it you need a new one from the site.' : 'Nyx can\'t sign in there any more. Your account on the site stays as it is.',
    action: 'Remove', danger: true, submit: async () => { show(await call('/api/logins/remove', { bot, id: login.id })) },
  })
  /** @param {Login} login */
  const open = login => chooseFrom({ title: login.site, options: [
    ['edit', 'Change', () => write(login)],
    ['trash', 'Remove', () => remove(login), { danger: true }],
  ] })

  /** @param {{ logins: Login[] }} data */
  function show({ logins }) {
    if (isClosed()) return
    body.replaceChildren(group(bot ? helperOf(bot)?.name ?? bot : 'Nyx', [
      logins.length === 0 ? nothing('None yet. Add one, and Nyx can sign in there for you.') : logins.map(login => row({
        title: h('span', { dir: 'auto' }, login.site),
        sub: [
          h('small', { dir: 'auto' }, login.user || t('Without a user name')),
          login.alsoAt.length === 0 ? '' : h('small', {}, `Also used at ${login.alsoAt.join(', ')}`),
          login.hasCode || login.isHers ? h('span.pills', {}, login.hasCode ? h('span.pill', {}, 'With a code') : '', login.isHers ? h('span.pill', {}, 'Generated') : '') : '',
        ],
        onclick: () => open(login),
      })),
      row({ title: 'Add a sign-in', lead: 'plus', onclick: () => write() }),
    ], { note: 'Nyx fills them in only on the site that they belong to, and never sees the passwords. They are stored encrypted on your server.' }))
  }

  void call(`/api/logins?bot=${encodeURIComponent(bot)}`).then(show).catch((error) => {
    if (!isClosed()) body.replaceChildren(nothing('This needs a connection.'))
    say(error)
  })
  return [body]
}
