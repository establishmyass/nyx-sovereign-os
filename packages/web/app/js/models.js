/** The AI model that she thinks with: whose it is, how much she uses, and the keys. */

import { call } from './api.js'
import { ask, chooseFrom, h, say, toast } from './dom.js'
import { t } from './i18n.js'
import { group, row, selectRow, switchRow } from './parts.js'

/** @param {any} key @param {() => unknown} refresh */
export async function editKey(key, refresh) {
  const isAddress = key.name.endsWith('_URL')
  const done = await ask({
    title: isAddress ? key.label : `${key.label} key`,
    about: isAddress ? 'Its address, for example http://192.168.1.20:8888. Its settings must allow the format "json". Leave it empty to stop using it.' : 'She tries it first. It is stored encrypted on your server and never shown again. Leave it empty to remove the key.',
    fields: [h('input', { type: isAddress ? 'text' : 'password', name: 'value', autocomplete: 'off', 'aria-label': isAddress ? 'Address' : 'Key' })],
    action: 'Save',
    submit: async (form) => {
      const value = String(form.get('value')).trim()
      // An empty field removes it. Anything else is tried for real first, and a key that is refused isn't kept.
      const answer = value === '' || key.isPlan === true ? await call('/api/nyx/key', { name: key.name, value }) : await call('/api/setup/key', { name: key.name, value })
      if (answer.step !== undefined) toast(answer.step.words)
    },
  })
  if (done) await refresh()
}

/** @param {number} current @param {() => unknown} refresh */
async function editLimit(current, refresh) {
  const done = await ask({
    title: 'Daily limit',
    about: 'In US dollars, by the prices of the providers. When it is used up, she waits until the next day (UTC). 0 means no limit.',
    fields: [h('input', { type: 'text', name: 'usd', inputmode: 'decimal', required: true, value: String(current), 'aria-label': 'Dollars per day' })],
    action: 'Save',
    submit: form => call('/api/nyx/daily-limit', { usd: String(form.get('usd')).trim().replace(',', '.') }),
  })
  if (done) await refresh()
}

/** @param {() => unknown} refresh */
async function copilotLogin(refresh) {
  let isOpen = true
  const state = h('p', { role: 'status' }, 'Waiting for GitHub…')
  /** @type {any} */
  let start
  try {
    start = await call('/api/models/sign-in/copilot', {})
  } catch (error) {
    say(error)
    return
  }
  const done = ask({
    title: 'Sign in with GitHub Copilot',
    about: h('div', {}, h('p', {}, 'Open ', h('a', { href: start.verificationUri, target: '_blank', rel: 'noopener noreferrer' }, start.verificationUri), ' and enter:'), h('p.big-code', {}, start.userCode), state),
    action: 'Close', cancel: null, submit: () => undefined,
  }).then(() => { isOpen = false })
  const poll = async () => {
    const waitMs = Math.max(2000, Number(start.intervalSec ?? 5) * 1000)
    while (isOpen) {
      await new Promise((resolve) => { setTimeout(resolve, waitMs) })
      if (!isOpen) return
      const { status, words } = await call('/api/models/sign-in/copilot/check', { flowId: start.flowId })
      if (status === 'pending') continue
      state.textContent = t(words)
      if (status === 'authorized') await refresh()
      return
    }
  }
  poll().catch((error) => { state.textContent = t(error instanceof Error ? error.message : String(error)) })
  await done
}

/** @param {any} data @param {() => unknown} refresh */
export function modelPage({ models }, refresh) {
  const providers = /** @type {{ id: string, label: string }[]} */ (models.providers ?? [])
  const active = models.activeProvider ?? 'deepseek'
  const label = providers.find(item => item.id === active)?.label ?? (active === 'deepseek' ? 'DeepSeek' : active)
  const plan = models.planSignIn ?? { enabled: false, keys: [] }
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
  const addKey = () => chooseFrom({ title: 'Add a key', about: 'Which provider is it from?', options: others.map((/** @type {any} */ key) => ['plus', key.label, () => editKey(key, refresh)]) })
  return [
    group('', [
      providers.length > 1 ? selectRow({ title: 'Provider', options: providers.map(item => [item.id, item.label]), value: active, change: async (value) => { await call('/api/nyx/model', { provider: value }); await refresh() } }) : '',
      selectRow({ title: 'How she thinks', options: [['fast', 'Fast'], ['mixed', 'Mixed'], ['best', 'Best'], ...models.choice === 'custom' ? [/** @type {[string, string]} */ (['custom', 'My own mix'])] : []], value: models.choice, change: value => value === 'custom' ? undefined : call('/api/nyx/model', { choice: value, provider: active }) }),
      row({ title: 'Daily limit', value: models.dailyLimitUsd > 0 ? `$${models.dailyLimitUsd.toFixed(2)}` : 'None', onclick: () => editLimit(models.dailyLimitUsd, refresh) }),
    ], { note: 'Fast is the cheapest. Mixed uses the stronger model for research and design. Best uses it for everything and costs more.' }),
    group('Keys', [
      ...saved.map((/** @type {any} */ key) => row({ title: key.label, value: 'Saved', onclick: () => editKey(key, refresh) })),
      others.length === 0 ? '' : row({ title: 'Add a key', onclick: addKey }),
      saved.length === 0 && !plan.enabled ? '' : row({ title: 'Test the connection', sub: result, onclick: test }),
    ], { note: 'What you write goes to the provider whose model she uses.' }),
    group('Subscription', [
      switchRow({ title: 'Plan sign-in (OAuth)', on: Boolean(plan.enabled), change: async (value) => { await call('/api/nyx/plan-sign-in', { enabled: value }); await refresh() } }),
      ...plan.enabled ? plan.keys.map((/** @type {any} */ key) => row({ title: key.label, value: key.configured ? 'Saved' : '', onclick: () => key.name !== 'COPILOT_GITHUB_TOKEN' ? editKey({ ...key, isPlan: true }, refresh) : chooseFrom({ title: key.label, options: [
        ['out', 'Sign in', () => copilotLogin(refresh)], ['edit', key.configured ? 'Change the token' : 'Add a token', () => editKey({ ...key, isPlan: true }, refresh)],
        key.configured ? ['trash', 'Sign out', () => call('/api/models/sign-in/copilot/forget', {}).then(refresh, say), { danger: true }] : undefined,
      ] }) })) : [],
    ], { note: 'Use personal subscriptions like Claude Max, ChatGPT Pro, Gemini Ultra or GitHub Copilot. Some providers restrict third-party apps; check their terms first.' }),
    group('', [row({ title: 'All providers and models', sub: 'Other providers, and a model for each kind of work', href: '/settings?page=providers' })]),
  ]
}
