/** The AI model that she thinks with: whose it is, how much she uses, and the keys. */

import { call } from './api.js'
import { ask, chooseFrom, h, toast } from './dom.js'
import { t } from './i18n.js'
import { group, row, selectRow } from './parts.js'

/** @param {any} key @param {() => unknown} refresh */
export async function editKey(key, refresh, model = false) {
  let recipient
  if (model) {
    const { providers, keyProviders } = await call('/api/setup/models')
    recipient = providers.find((/** @type {any} */ item) => item.id === keyProviders?.[key.name])?.recipient
  }
  const isAddress = key.name.endsWith('_URL')
  const keyNotice = t('Nyx tries it first. It is stored encrypted on your server and never shown again. Leave it empty to remove the key.')
  const done = await ask({
    title: isAddress ? key.label : `${key.label} key`,
    about: isAddress ? 'Its address, for example http://192.168.1.20:8888. Its settings must allow the format "json". Leave it empty to stop using it.'
      : recipient ? h('span', {}, t('Destination'), ' ', h('bdi', {}, recipient), h('br'), keyNotice) : keyNotice,
    fields: [h('input', { type: isAddress ? 'text' : 'password', name: 'value', autocomplete: 'off', 'aria-label': isAddress ? 'Address' : 'Key' })],
    action: 'Save',
    submit: async (form) => {
      const value = String(form.get('value')).trim()
      // An empty field removes it. Anything else is tried for real first, and a key that is refused isn't kept.
      const answer = value === '' ? await call('/api/nyx/key', { name: key.name, value }) : await call('/api/setup/key', { name: key.name, value, ...(model ? { saveOnly: true, recipient: recipient ?? '' } : {}) })
      if (answer.step !== undefined) toast(answer.step.words)
    },
  })
  if (done) await refresh()
}

/** @param {number} current @param {() => unknown} refresh */
async function editLimit(current, refresh) {
  const done = await ask({
    title: 'Daily limit',
    about: 'In US dollars, by the prices of the providers. When it is used up, Nyx waits until midnight where you are. 0 means no limit.',
    fields: [h('input', { type: 'text', name: 'usd', inputmode: 'decimal', required: true, value: String(current), 'aria-label': 'Dollars per day' })],
    action: 'Save',
    submit: form => call('/api/nyx/daily-limit', { usd: String(form.get('usd')).trim().replace(',', '.') }),
  })
  if (done) await refresh()
}

/** @param {any} data @param {() => unknown} refresh */
export function modelPage({ models }, refresh) {
  const providers = /** @type {{ id: string, label: string }[]} */ (models.providers ?? [])
  const active = models.activeProvider ?? 'deepseek'
  const label = providers.find(item => item.id === active)?.label ?? (active === 'deepseek' ? 'DeepSeek' : active)
  const result = h('small', { role: 'status' })
  const test = async (/** @type {any} */ event) => {
    const button = event.currentTarget
    button.disabled = true
    result.textContent = t(`Asking ${label}…`)
    try {
      result.textContent = t((await call('/api/nyx/test-model', {})).words)
    } catch (error) {
      result.textContent = t(error instanceof Error ? error.message : String(error))
    }
    button.disabled = false
  }
  const saved = models.keys.filter((/** @type {any} */ key) => key.configured)
  const others = models.keys.filter((/** @type {any} */ key) => !key.configured)
  const addKey = () => chooseFrom({ title: 'Add a key', about: 'Which provider is it from?', options: others.map((/** @type {any} */ key) => ['plus', key.label, () => editKey(key, refresh, true)]) })
  const pinned = models.pinned
  return [
    group('', [
      pinned ? row({ title: 'Reasoning', href: '/settings?page=providers', value: pinned.effort === 'custom' ? 'My own mix' : pinned.effort === 'max' ? 'Max' : pinned.effort,
        sub: h('small', {}, h('span', { dir: 'auto' }, pinned.route), h('br'), 'All roles use this model. No fallback.') }) : '',
      models.backupProviders?.length ? row({ title: 'Saved backup providers', href: '/settings?page=providers',
        sub: h('small', {}, h('bdi', {}, models.backupProviders.join(', ')), h('br'),
          'A backup can receive earlier messages and memories. Select one model for everything to remove backups.') }) : '',
      row({ title: 'Connect a model', href: '/what-works?step=model', sub: 'Choose a single model for all work' }),
      providers.length > 1 && !pinned ? selectRow({ title: 'Provider', options: providers.map(item => [item.id, item.label]), value: active, change: async (value) => { await call('/api/nyx/model', { provider: value }); await refresh() } }) : '',
      // Without a key nothing is chosen yet.
      models.thinksWith === '' || pinned ? '' : selectRow({ title: 'Reasoning', options: [['fast', 'Fast'], ['mixed', 'Mixed'], ['best', 'Best'], ...models.choice === 'custom' ? [/** @type {[string, string]} */ (['custom', 'My own mix'])] : []], value: models.choice, change: value => value === 'custom' ? undefined : call('/api/nyx/model', { choice: value, provider: active }) }),
      row({ title: 'Daily limit', sub: 'Nyx reserves the maximum estimated cost before a call. A low limit may block even a short request.', value: models.dailyLimitUsd > 0 ? `$${models.dailyLimitUsd.toFixed(2)}` : 'None', onclick: () => editLimit(models.dailyLimitUsd, refresh) }),
    ], { note: models.thinksWith === '' || pinned ? '' : 'Fast is the cheapest. Mixed uses the stronger model for research and design. Best uses it for everything and costs more.' }),
    group('Keys', [
      ...saved.map((/** @type {any} */ key) => row({ title: key.label, value: 'Saved', onclick: () => editKey(key, refresh, true) })),
      others.length === 0 ? '' : row({ title: 'Add a key', onclick: addKey }),
      saved.length === 0 ? '' : row({ title: 'Test the connection', sub: result, onclick: test }),
    ], { note: 'What you write goes to the provider whose model Nyx uses. A Claude or ChatGPT plan is no key: it works only in programs of these companies.' }),
    group('', [row({ title: 'All providers and models', sub: 'Other providers, and a model for each kind of work', href: '/settings?page=providers' })]),
  ]
}
