/** A private Start identifies the candidate. Only the signed-in owner's explicit confirmation grants access. */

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
  const input = h('input', { type: 'password', name: 'token', required: true, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: 'Paste the token here', 'aria-label': 'Token' })
  const button = h('button.primary', { type: 'submit' }, 'Go on')
  const words = h('p.trying', { role: 'status' })
  const el = h('div')
  let active = ''
  let timer = 0
  const forget = () => {
    clearTimeout(timer)
    if (sessionStorage.getItem('nyx.telegram.pending') === active) sessionStorage.removeItem('nyx.telegram.pending')
    active = ''
    input.value = ''
  }
  /** @param {unknown} error */
  const fail = (error) => { words.className = 'trying bad'; words.textContent = t(error instanceof Error ? error.message : String(error)) }

  /** @param {string} token */
  async function start(token, resume = '') {
    words.className = 'trying'
    words.textContent = t('Asking Telegram…')
    input.value = ''
    const request = resume ? call('/api/setup/telegram/resume', { id: resume }) : call('/api/setup/telegram', { token })
    token = ''
    const bot = await request
    active = bot.id
    sessionStorage.setItem('nyx.telegram.pending', bot.id)
    timer = window.setTimeout(() => {
      if (active !== bot.id) return
      forget()
      if (!isClosed()) { showForm(); fail(new Error('This took too long, so the link no longer counts. Start again.')) }
    }, bot.expiresInMs ?? 900000)
    if (isClosed()) return
    const stop = () => {
      forget()
      void call('/api/setup/telegram/cancel', { id: bot.id }).catch(say)
      showForm()
    }
    const state = h('p.trying', { role: 'status' }, 'Waiting for you to press Start…')
    el.replaceChildren(h('div.card.scan', {}, h('img', { alt: 'QR code that opens the bot', src: `data:image/svg+xml,${encodeURIComponent(bot.qr)}` }), h('div', {},
      h('ol.steps', {}, h('li', {}, 'Scan this with the camera of your phone, or open ', link(bot.link, `@${bot.bot}`), ' on this device.'), h('li', {}, 'Press Start in your own private chat with the bot. Return here to check the account before allowing it.')))), state,
      h('p.note', {}, 'Keep this link private. It expires in 15 minutes.'), h('button.small', { type: 'button', onclick: stop }, 'Cancel pairing'))
    try {
      for (;;) {
        const { owner } = await callPatiently('/api/setup/telegram/wait', { id: bot.id })
        if (isClosed() || !el.isConnected || active !== bot.id) return
        if (owner === null) continue
        if (!/^[1-9]\d{0,15}$/.test(owner.id)) throw new Error('Invalid Telegram account. Start again.')
        const approve = h('button.primary', { type: 'button', onclick: async () => {
          if (approve.disabled || active !== bot.id || isClosed()) return
          approve.disabled = cancel.disabled = true
          try {
            const { step } = await call('/api/setup/telegram/confirm', { id: bot.id, account: owner.id })
            forget()
            if (!isClosed()) done(step)
          } catch (error) { if (!isClosed() && active === bot.id) { showForm(); fail(error) } }
        } }, 'Allow and send greeting')
        const cancel = h('button', { type: 'button', onclick: stop }, 'Not my account')
        el.replaceChildren(h('div.card.pair-check', {}, h('b', {}, 'Check the Telegram account'),
          h('p', {}, h('bdi', { dir: 'auto' }, owner.name)), h('p', {}, 'Telegram user ID', ' · ', h('bdi', { dir: 'ltr' }, owner.id)),
          h('p.note', {}, 'A name can be copied. Check the numeric ID before allowing access.'),
          h('p.note', {}, 'This account will be allowed to give Nyx instructions. Check its numeric ID before continuing.'),
          h('p.note', {}, 'A greeting will be sent to this account only after you confirm.'),
          h('div.buttons', {}, approve, cancel)))
        return
      }
    } catch (error) {
      if (isClosed() || active !== bot.id) return
      words.className = 'trying'
      showForm()
      fail(error)
    }
  }
  function showForm() {
    forget()
    button.disabled = false
    words.textContent = ''
    el.replaceChildren(h('form.key-form', { onsubmit: async (/** @type {Event} */ event) => {
      event.preventDefault()
      if (button.disabled) return
      button.disabled = true
      await start(input.value.trim()).catch(fail)
      button.disabled = false
    } }, h('ol.steps', {},
      h('li', {}, 'In Telegram, open ', link('https://t.me/BotFather', '@BotFather'), ' and send /newbot. Any name works.'),
      h('li', {}, 'Copy the token that it gives you, and paste it here.')), h('div.inline', {}, input, button), words),
    hasToken ? h('p.note', {}, 'The existing bot and its allowed accounts will be replaced if you confirm a different bot.') : '',
    hasToken ? h('button.small', { type: 'button', onclick: () => {
      if (button.disabled) return
      button.disabled = true
      void start('').catch(error => { button.disabled = false; fail(error) })
    } }, 'Allow one more account with the bot from before') : '')
  }
  const pending = sessionStorage.getItem('nyx.telegram.pending')
  if (!pending) showForm()
  else {
    active = pending
    el.replaceChildren(words)
    void start('', pending).catch(error => { showForm(); fail(error) })
  }
  return el
}

export function telegramScreen() {
  let closed = false
  const body = h('div.setup')
  const view = page({ title: 'Telegram', back: '/connections', about: 'Use BotFather to create a bot, open its private link, then confirm your numeric Telegram ID here.' }, body)
  void call('/api/nyx').then(({ connections }) => {
    if (closed) return
    const hasToken = connections.some((/** @type {any} */ app) => app.channel === 'telegram' && app.connected)
    body.append(telegramForm({ hasToken, isClosed: () => closed, done: (step) => { toast(step.words); go('/connections') } }))
  }).catch(say)
  return { el: view.el, close() { closed = true; body.replaceChildren() } }
}
