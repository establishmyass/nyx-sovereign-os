/** Connecting a Telegram bot: the token, then one press on Start in Telegram. Nobody has to look up a number. */

import { call, callPatiently } from './api.js'
import { go, h, say, toast } from './dom.js'
import { t } from './i18n.js'
import { page } from './parts.js'

const link = (/** @type {string} */ href, /** @type {string} */ words) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, words)

/**
 * @param {{ hasToken: boolean, isClosed: () => boolean, done: (step: any) => void }} options `hasToken`: a bot is
 * saved already, and one more account can use it.
 */
function telegramForm({ hasToken, isClosed, done }) {
  const input = h('input', { type: 'password', name: 'token', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: 'Paste the token here', 'aria-label': 'Token' })
  const button = h('button.primary', { type: 'submit' }, 'Go on')
  const words = h('p.trying', { role: 'status' })
  const el = h('div')
  /** @param {unknown} error */
  const fail = (error) => { words.className = 'trying bad'; words.textContent = t(error instanceof Error ? error.message : String(error)) }

  /** @param {string} token */
  async function start(token) {
    words.className = 'trying'
    words.textContent = t('Asking Telegram…')
    const bot = await call('/api/setup/telegram', { token })
    if (isClosed()) return
    const state = h('p.trying', { role: 'status' }, 'Waiting for you to press Start…')
    el.replaceChildren(h('div.card.scan', {}, h('img', { alt: 'QR code that opens the bot', src: `data:image/svg+xml,${encodeURIComponent(bot.qr)}` }), h('div', {},
      h('ol.steps', {}, h('li', {}, 'Scan this with the camera of your phone, or open ', link(bot.link, `@${bot.bot}`), ' on this device.'), h('li', {}, 'In Telegram, press Start. So she knows which account is yours, and answers nobody else.')))), state)
    try {
      for (;;) {
        const { step } = await callPatiently('/api/setup/telegram/wait', { id: bot.id })
        if (isClosed() || !el.isConnected) return
        if (step !== null) { done(step); return }
      }
    } catch (error) {
      words.className = 'trying'
      showForm()
      fail(error)
    }
  }
  function showForm() {
    el.replaceChildren(h('form.key-form', { onsubmit: async (/** @type {Event} */ event) => {
      event.preventDefault()
      button.disabled = true
      await start(input.value.trim()).catch(fail)
      button.disabled = false
    } }, h('ol.steps', {},
      h('li', {}, 'In Telegram, open ', link('https://t.me/BotFather', '@BotFather'), ' and send /newbot. Any name works.'),
      h('li', {}, 'Copy the token that it gives you, and paste it here.')), h('div.inline', {}, input, button), words),
    hasToken ? h('button.small', { type: 'button', onclick: () => { void start('').catch(fail) } }, 'Allow one more account with the bot from before') : '')
  }
  showForm()
  return el
}

export function telegramScreen() {
  let closed = false
  const body = h('div.setup')
  const view = page({ title: 'Telegram', back: '/connections', about: 'She answers there like anyone else you write to, and asks you there too when something needs your yes. She answers only you.' }, body)
  void call('/api/nyx').then(({ connections }) => {
    if (closed) return
    const hasToken = connections.some((/** @type {any} */ app) => app.channel === 'telegram' && app.connected)
    body.append(telegramForm({ hasToken, isClosed: () => closed, done: (step) => { toast(step.words); go('/connections') } }))
  }).catch(say)
  return { el: view.el, close() { closed = true } }
}
