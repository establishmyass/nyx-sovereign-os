/** The keys that are saved on her server: by name, never with their value. */

import { call } from './api.js'
import { ask, chooseFrom, h, say, toast } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, row } from './parts.js'

/** Home Assistant, the program that many smart homes run on. @param {{ address: string, isSet: boolean }} home @param {() => unknown} refresh */
export const homeRow = (home, refresh) => row({ title: 'Home Assistant', sub: 'Lights, heating and everything else at home', value: home.isSet ? 'Saved' : 'Set up', onclick: async () => {
  const done = await ask({
    title: 'Home Assistant',
    about: 'In Home Assistant, open your profile, then Security, and make a long-lived access token. She tries it first. Leave the address empty to stop using it.',
    fields: [
      h('div', {}, h('label', { for: 'home-address' }, 'Address'), h('input', { id: 'home-address', type: 'text', name: 'address', inputmode: 'url', autocapitalize: 'none', autocomplete: 'off', placeholder: 'http://192.168.1.20:8123', value: home.address })),
      h('div', {}, h('label', { for: 'home-token' }, home.isSet ? 'New token, or empty to keep the one from before' : 'Token'), h('input', { id: 'home-token', type: 'password', name: 'token', autocomplete: 'off' })),
    ],
    action: 'Save',
    submit: async form => { toast((await call('/api/keys/home', { address: form.get('address'), token: form.get('token') })).words) },
  })
  if (done) await refresh()
} })

/** @param {() => boolean} isClosed */
export function keysPage(isClosed) {
  const body = h('div.stack', {}, nothing('Looking…'))

  /** @param {{ name: string, label: string }} [key] */
  const write = async (key) => {
    const done = await ask({
      title: key === undefined ? 'Add a key' : key.label,
      about: key === undefined ? 'For a tool or a plugin that asks for one. She uses it by its name, and never sees what it is.' : 'The new one takes the place of the old one. It is stored encrypted and never shown again.',
      fields: [
        key === undefined ? h('div', {}, h('label', { for: 'key-name' }, 'Name'), h('input', { id: 'key-name', type: 'text', name: 'name', required: true, maxlength: 80, autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false', placeholder: 'WEATHER_KEY' })) : '',
        h('div', {}, h('label', { for: 'key-value' }, 'Key'), h('input', { id: 'key-value', type: 'password', name: 'value', required: true, autocomplete: 'off' })),
      ],
      action: 'Save',
      submit: form => call('/api/keys/save', { name: key?.name ?? String(form.get('name')).trim().replace(/[\s-]+/g, '_').toUpperCase(), value: form.get('value') }),
    })
    if (done) { toast('Saved'); await refresh() }
  }
  /** @param {{ name: string, label: string }} key */
  const open = key => chooseFrom({ title: key.label, options: [
    ['edit', 'Replace it', () => write(key)],
    ['trash', 'Remove', async () => {
      if (await ask({ title: `Remove ${key.label}?`, about: 'What uses this key stops working. The key can\'t be brought back.', action: 'Remove', danger: true, submit: () => call('/api/keys/remove', { name: key.name }) })) await refresh()
    }, { danger: true }],
  ] })
  /** @param {{ name: string, label: string }} key @param {() => unknown} onclick */
  const line = (key, onclick) => row({ title: h('span', { dir: 'auto' }, t(key.label)), sub: key.label === key.name ? '' : h('small', {}, h('code', {}, key.name)), onclick })

  async function refresh() {
    try {
      const { keys, onServer, hers, home } = await call('/api/keys')
      if (isClosed()) return
      body.replaceChildren(
        group('', [
          keys.length === 0 ? nothing('No key is saved here yet.') : keys.map((/** @type {any} */ key) => line(key, () => open(key))),
          row({ title: 'Add a key', onclick: () => write() }),
        ], { note: 'They are stored encrypted on your server. Nobody can read them here, not even you.' }),
        group('Smart home', [homeRow(home, refresh)]),
        onServer.length === 0 ? '' : group('From the settings file on your server', onServer.map((/** @type {any} */ key) => line(key, () => write(key))), { note: 'One that you save here goes before the one in the file.' }),
        hers.length === 0 ? '' : group('Kept for something else', hers.map((/** @type {string} */ label) => row({ title: h('span', { dir: 'auto' }, t(label)) })), { note: 'These go when you remove what they belong to.' }),
      )
    } catch (error) {
      if (!isClosed()) body.replaceChildren(nothing('This needs a connection.'))
      say(error)
    }
  }
  void refresh()
  return [body]
}
