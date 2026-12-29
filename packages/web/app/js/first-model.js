/** One explicit connection, then a blank chat. No probe on load or on changing a field. */
import { call } from './api.js'
import { go, h } from './dom.js'
import { face } from './face.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
import { bar } from './parts.js'

export function firstModelScreen() {
  let closed = false
  let busy = false
  const content = h('div.stack')
  const status = h('p.note', { role: 'status', 'aria-live': 'polite' }, 'Loading…')
  const skip = () => {
    try { sessionStorage.setItem('nyx.setupLater', '1') } catch { /* Storage unavailable. */ }
    go('/')
  }
  const later = h('button.small', { type: 'button', onclick: skip }, 'Later')
  const el = h('div.scroll.connect-model', {}, bar({ right: later }),
    h('div.page', {}, h('div.intro', {}, face(62), h('h1', {}, 'Connect a model'),
      h('p', {}, 'Choose who receives your messages. You can connect other services later.')), content, status))
  /** @param {any} error */
  function failed(error) {
    status.classList.add('bad')
    status.textContent = t(error.message)
  }
  async function load() {
    const { providers, active } = await call('/api/setup/models')
    if (closed) return
    const provider = h('select', { id: 'connect-provider' },
      providers.map((/** @type {any} */ p) => h('option', { value: p.id, selected: p.configured && active.startsWith(p.id + '/') }, p.label)),
      h('option', { value: 'compatible' }, 'Local or OpenAI-compatible'))
    const fields = h('fieldset')
    const options = h('div.connect-fields')
    const submit = h('button.primary.wide', { type: 'submit' }, 'Verify and start')
    const action = h('form', { autocomplete: 'off' }, fields, submit)
    fields.append(h('label', { for: provider.id }, 'Provider'), provider, options)
    const model = h('input', { id: 'connect-model', type: 'text', list: 'connect-names', required: true,
      autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', maxlength: 200, placeholder: 'Model ID' })
    const names = h('datalist', { id: 'connect-names' })
    const address = h('input', { id: 'connect-url', type: 'url', placeholder: 'http://localhost:11434/v1', autocapitalize: 'none', spellcheck: 'false' })
    const key = h('input', { id: 'connect-key', type: 'password', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' })
    const price = h('p.note')
    const selected = () => providers.find((/** @type {any} */ p) => p.id === provider.value)
    function pricing() {
      const size = selected()?.models.find((/** @type {any} */ item) => item.id === model.value.trim())
      price.replaceChildren(size?.input ? h('span', {}, 'Per million tokens', ' · ', 'Input', ' $' + size.input, ' · ', 'Output', ' $' + size.output)
        : t('Check rates with your provider.'))
      const tier = size?.longContext
      if (tier) price.append(h('br'), h('span', {}, 'Input tokens', ' ≥ ' + tier.fromInputTokens.toLocaleString(), ' · ',
        'Input', ' $' + tier.input, ' · ', 'Output', ' $' + tier.output))
    }
    function show() {
      const p = selected()
      status.textContent = ''
      key.value = ''
      address.value = ''
      key.placeholder = t(p ? p.configured ? 'Use saved key' : 'Paste the key here' : 'Optional')
      key.required = Boolean(p && !p.configured)
      address.required = !p
      model.value = p ? (p.configured && active.startsWith(p.id + '/') ? active.slice(p.id.length + 1) : p.models[0]?.id ?? '') : ''
      names.replaceChildren(...(p?.models ?? []).map((/** @type {any} */ item) => h('option', { value: item.id })))
      options.replaceChildren(
        ...(p ? [h('p.note', {}, 'Destination', ' · ', h('span', { dir: 'auto' }, p.recipient))] :
          [h('label', { for: address.id }, 'Server address'), address, h('p.note', {}, 'Use the address reachable from your Nyx server. HTTP is unencrypted.')]),
        h('label', { for: model.id }, 'Model ID'), model, names, price,
        h('div.key-label', {}, h('label', { for: key.id }, 'API key'), !p?.page ? '' :
          h('a', { href: p.page, target: '_blank', rel: 'noopener noreferrer' }, 'Get a key')),
        key, h('p.note', {}, 'One short test may cost money. No chats or memories are sent. This model will handle all roles without fallback.'))
      pricing()
    }
    action.onsubmit = async (/** @type {Event} */ event) => {
      event.preventDefault()
      if (busy) return
      busy = fields.disabled = submit.disabled = true
      status.classList.remove('bad')
      status.textContent = t('Waiting for a reply…')
      try {
        await call('/api/setup/connect', { provider: provider.value, model: model.value, recipient: selected()?.recipient, key: key.value, address: address.value })
        key.value = ''
        try { sessionStorage.removeItem('nyx.setupLater') } catch { /* Storage unavailable. */ }
        if (!closed) {
          history.replaceState(history.state, '', '/')
          startChat()
        }
      } catch (error) {
        if (!closed) failed(error)
      } finally { busy = fields.disabled = submit.disabled = false }
    }
    provider.onchange = show
    model.oninput = pricing
    show()
    content.replaceChildren(action)
  }
  void load().catch(error => {
    if (closed) return
    failed(error)
    content.replaceChildren(h('button', { type: 'button', onclick: () => go('/what-works?step=model') }, 'Try again'))
  })
  return { el, close() { closed = true } }
}
