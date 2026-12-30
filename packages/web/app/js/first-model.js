/** One explicit connection, then a blank chat. No probe on load or on changing a field. */
import { call } from './api.js'
import { go, h, parseUrl, toast } from './dom.js'
import { face } from './face.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
import { bar } from './parts.js'

export function firstModelScreen(customOnly = false) {
  const inSettings = customOnly || history.state?.settingsFlow === true
  let closed = false
  let busy = false
  const content = h('div.stack')
  const status = h('p.note', { role: 'status', 'aria-live': 'polite' }, 'Loading…')
  const skip = () => {
    try { sessionStorage.setItem('nyx.setupLater', '1') } catch { /* Storage unavailable. */ }
    go('/')
  }
  const later = h('button.small', { type: 'button', onclick: skip }, 'Later')
  const el = h('div.scroll.connect-model', {}, bar(inSettings ? { back: '/settings' } : { right: later }),
    h('div.page', {}, h('div.intro', {}, customOnly ? '' : face(62), h('h1', {}, customOnly ? 'Custom API provider' : 'Connect a model'),
      customOnly ? '' : h('p', {}, 'Choose who receives your messages. You can connect other services later.')), content, status))
  /** @param {any} error */
  function failed(error) {
    status.classList.add('bad')
    status.textContent = t(error.message)
    status.scrollIntoView({ block: 'nearest' })
  }
  async function load() {
    const { providers, active, first } = await call('/api/setup/models')
    if (closed) return
    const provider = h('select', { id: 'connect-provider' },
      providers.map((/** @type {any} */ p) => h('option', { value: p.id, selected: p.configured && active.startsWith(p.id + '/') }, p.label)))
    const fields = h('fieldset')
    const options = h('div.connect-fields')
    const submit = h('button.primary.wide', { type: 'submit' }, 'Verify and start')
    const action = h('form', { autocomplete: 'off' }, fields, submit)
    let custom = customOnly
    const presetButton = h('button', { type: 'button', onclick: () => switchSource(false) }, 'Providers')
    const customButton = h('button', { type: 'button', onclick: () => switchSource(true) }, 'Custom API')
    const presets = h('div', {}, h('label', { for: provider.id }, 'Provider'), provider)
    if (!customOnly) fields.append(h('div.model-source', { role: 'group', 'aria-label': 'Connection type' }, presetButton, customButton), presets)
    fields.append(options)
    function switchSource(value) {
      if (custom === value || busy) return
      custom = value
      show()
    }
    const protocol = h('select', { id: 'connect-protocol' },
      h('option', { value: 'openai' }, 'OpenAI Chat Completions'),
      h('option', { value: 'anthropic' }, 'Anthropic Messages'),
      h('option', { value: 'gemini' }, 'Google Gemini'))
    const name = h('input', { id: 'connect-name', type: 'text', maxlength: 40, placeholder: 'Defaults to the server name', autocomplete: 'off' })
    const scope = h('select', { id: 'connect-scope' },
      h('option', { value: 'save' }, 'Save only, keep current models'),
      h('option', { value: 'all' }, 'Use for all work'))
    const notice = h('p.note')
    const saveOnly = () => custom && inSettings && !first && scope.value === 'save'
    function explain() {
      model.required = !saveOnly()
      modelLabel.textContent = t(saveOnly() ? 'Model ID (optional)' : 'Model ID')
      model.placeholder = t(saveOnly() ? 'Detect automatically' : 'Model ID')
      submit.textContent = t(saveOnly() ? 'Verify and save' : 'Verify and start')
      notice.textContent = t(saveOnly()
        ? 'One short test may cost money. Current assignments stay the same.'
        : 'One short test may cost money. No chats or memories are sent. This model will handle all roles without fallback.')
    }
    scope.onchange = explain
    const model = h('input', { id: 'connect-model', type: 'text', list: 'connect-names', required: true,
      autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', maxlength: 200, placeholder: 'Model ID' })
    const modelLabel = h('label', { for: model.id })
    const names = h('datalist', { id: 'connect-names' })
    const address = h('input', { id: 'connect-url', type: 'url', placeholder: 'http://localhost:11434/v1', autocapitalize: 'none', spellcheck: 'false' })
    const key = h('input', { id: 'connect-key', type: 'password', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' })
    const price = h('p.note')
    const selected = () => custom ? undefined : providers.find((/** @type {any} */ p) => p.id === provider.value)
    function hint() {
      address.placeholder = protocol.value === 'gemini' ? 'https://example.com/v1beta' : 'https://example.com/v1'
    }
    protocol.onchange = () => { key.value = ''; hint() }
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
      el.classList.toggle('custom-api', custom)
      presetButton.setAttribute('aria-pressed', String(!custom))
      customButton.setAttribute('aria-pressed', String(custom))
      presets.hidden = custom
      status.textContent = ''
      status.classList.remove('bad')
      key.value = ''
      key.placeholder = t(p ? p.configured ? 'Use saved key' : 'Paste the key here' : 'Optional')
      key.required = Boolean(p && !p.configured)
      address.required = !p
      model.value = p ? (p.configured && active.startsWith(p.id + '/') ? active.slice(p.id.length + 1) : p.models[0]?.id ?? '') : ''
      names.replaceChildren(...(p?.models ?? []).map((/** @type {any} */ item) => h('option', { value: item.id })))
      const modelField = h('div', {}, modelLabel, model, names, p ? price : '')
      const keyField = h('div', {}, h('div.key-label', {}, h('label', { for: key.id }, 'API key'), !p?.page ? '' :
        h('a', { href: p.page, target: '_blank', rel: 'noopener noreferrer' }, 'Get a key')), key)
      options.replaceChildren(
        ...(p ? [h('p.note', {}, 'Destination', ' · ', h('span', { dir: 'auto' }, p.recipient))] :
          [h('div.api-pair', {},
            h('div', {}, h('label', { for: protocol.id }, 'API protocol'), protocol),
            h('div', {}, h('label', { for: name.id }, 'Provider name (optional)'), name)),
            h('label', { for: address.id }, 'Base URL'), address,
            h('p.note', {}, 'Use an address reachable from Nyx. Keys require HTTPS outside localhost.')]),
        h(custom ? 'div.api-pair' : 'div', {}, modelField, keyField),
        ...(custom && inSettings && !first ? [h('label', { for: scope.id }, 'After verification'), scope] : []), notice)
      hint()
      explain()
      pricing()
    }
    action.onsubmit = async (/** @type {Event} */ event) => {
      event.preventDefault()
      if (busy) return
      busy = fields.disabled = submit.disabled = true
      status.classList.remove('bad')
      status.textContent = t('Waiting for a reply…')
      status.scrollIntoView({ block: 'nearest' })
      try {
        const candidate = custom
          ? { provider: 'compatible', model: model.value, key: key.value, protocol: protocol.value, address: address.value, name: name.value.trim() || parseUrl(address.value)?.host }
          : { provider: provider.value, model: model.value, recipient: selected()?.recipient, key: key.value }
        const saving = saveOnly()
        await call(saving ? '/api/models/own' : '/api/setup/connect', candidate)
        key.value = ''
        if (saving) {
          if (!closed) {
            toast('Provider saved. Choose which tasks use it.')
            const providersUrl = '/settings?page=providers'
            if (history.state?.prev !== providersUrl) history.replaceState(history.state, '', providersUrl)
            go(providersUrl)
          }
          return
        }
        try { sessionStorage.removeItem('nyx.setupLater') } catch { /* Storage unavailable. */ }
        if (!closed) {
          if (inSettings) {
            toast('The model answered.')
            dispatchEvent(new Event('nyx:close-settings'))
            return
          }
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
    content.replaceChildren(h('button', { type: 'button', onclick: () => go(location.pathname + location.search) }, 'Try again'))
  })
  return { el, close() { closed = true; content.replaceChildren() } }
}
