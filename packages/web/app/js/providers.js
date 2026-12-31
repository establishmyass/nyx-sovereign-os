/** AI providers beyond the usual ones, addresses of the owner's own, and a model for each kind of work. */

import { call } from './api.js'
import { ask, chooseFrom, go, h, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, row, switchRow } from './parts.js'

/** Names stay as they are in every language. @param {string} name */
const named = name => h('span', { dir: 'auto' }, name)
/** @param {string} id @param {string} label @param {Record<string, unknown>} props */
const field = (id, label, props) => h('div', {}, h('label', { for: id }, label), h('input', { id, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', ...props }))
/** @param {string} id @param {string} label @param {[string, string][]} options @param {string} [value] */
const choice = (id, label, options, value) => h('div', {}, h('label', { for: id }, label), h('select', { id, name: id }, options.map(([key, name]) => h('option', { value: key, selected: key === value }, name))))

/** How hard a model thinks, in the owner's words. @type {Record<string, string>} */
const THINKS = { '': 'As usual', low: 'Short', medium: 'Medium', high: 'Long', max: 'Maximum' }

/** @param {() => boolean} isClosed */
export function providersPage(isClosed, privacyOnly = false) {
  const body = h('div.stack')
  /** @type {any} */
  let data

  async function refresh() {
    try {
      data = await call('/api/models')
      if (!isClosed()) show()
    } catch (error) {
      if (data === undefined && !isClosed()) body.replaceChildren(nothing('This needs a connection.'))
      else say(error)
    }
  }
  /** Do something, and show what came of it. @param {() => Promise<any>} work */
  const then = async (work) => {
    try { const { words } = await work(); if (words) toast(words); await refresh() } catch (error) { say(error) }
  }

  /** @param {any} provider @param {string} work */
  async function chooseModel(provider, work) {
    const select = h('select', { id: 'model', name: 'model' })
    const list = h('div', {}, h('label', { for: 'model' }, 'Model'), select)
    const other = h('label', { for: 'other' })
    const fill = (/** @type {{ id: string, name: string }[]} */ models) => {
      select.replaceChildren(...models.map(model => h('option', { value: model.id, selected: model.id === select.value }, model.name)))
      list.hidden = models.length === 0
      other.textContent = t(models.length === 0 ? 'Name of the model' : 'Or the name of another one')
    }
    fill(provider.models)
    // What it offers today, which may be more than she knows.
    void call('/api/models/look', { id: provider.id }).then(({ models }) => { if (models.length > 0) fill(models) }, () => undefined)
    const done = await ask({
      title: provider.name,
      about: work === 'all'
        ? (provider.flatRatePlan
          ? 'Nyx tests this model first via your subscription plan ($0 API billing). This model will handle all roles without fallback.'
          : 'One short test may cost money. No chats or memories are sent. This model will handle all roles without fallback.')
        : 'Nyx tests this model first. If it answers, this role will use it without automatic fallback.',
      fields: [list, h('div', {}, other, h('input', { id: 'other', type: 'text', name: 'other', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' }))],
      action: 'Use it',
      submit: async (form) => {
        const model = String(form.get('other')).trim() || String(form.get('model') ?? '')
        toast((await call('/api/models/work', { id: work, route: `${provider.id}/${model}` })).words)
      },
    })
    if (done) await refresh()
  }
  /** @param {{ id: string, label: string, effort?: string }} work */
  const chooseEffort = ({ id, label, effort = '' }) => chooseFrom({ title: label, about: 'Higher reasoning effort can increase latency and cost.', options: ['', 'low', 'medium', 'high', 'max'].map(level => /** @type {[any, string, () => unknown]} */ ([level === effort ? 'check' : 'spark', THINKS[level] ?? level, () => then(() => call('/api/models/effort', { id, effort: level }))])) })
  /** @param {{ id: string, label: string, isUsual: boolean, effort?: string }} work */
  const chooseProvider = ({ id, label, isUsual, effort }) => {
    const ready = data.providers.filter((/** @type {any} */ item) => item.configured)
    if (ready.length === 0) { toast('Add a key first.'); return }
    void chooseFrom({ title: label, about: 'Whose model should do this?', options: [
      isUsual ? undefined : ['again', 'The usual one', () => then(() => call('/api/models/work', { id, route: '' }))],
      ...ready.map((/** @type {any} */ item) => /** @type {[any, string, () => unknown]} */ (['spark', item.name, () => chooseModel(item, id)])),
      effort === undefined ? undefined : ['clock', 'Reasoning effort', () => chooseEffort({ id, label, effort }), { sub: THINKS[effort] ?? effort }],
    ] })
  }

  /** A key for a provider that she knows, or the address of one at home. @param {any} provider */
  async function editKnown(provider) {
    const region = provider.regions.find((/** @type {any} */ item) => item.address === provider.address)
    const done = await ask({
      title: provider.name,
      about: h('p', {}, provider.needsKey ? 'Nyx tries the key first. It is stored encrypted on your server and never shown again.' : 'It runs on a computer of yours. Write the address where your server reaches it.', provider.page === '' ? '' : ' ', provider.page === '' ? '' : h('a', { href: provider.page, target: '_blank', rel: 'noopener noreferrer' }, 'Make a key there')),
      fields: [
        provider.needsKey ? '' : field('address', 'Address', { type: 'text', name: 'address', inputmode: 'url', required: true, value: provider.address }),
        field('key', !provider.needsKey ? 'Key, if it needs one' : provider.configured ? 'New key, or empty to keep the one from before' : 'Key', { type: 'password', name: 'key', required: provider.needsKey && !provider.configured }),
        provider.regions.length === 0 ? '' : choice('address', 'Where your account is', provider.regions.map((/** @type {any} */ item) => [item.address, item.name]), region?.address),
      ],
      action: 'Save',
      submit: async form => { toast((await call('/api/models/provider', { id: provider.id, key: form.get('key'), address: form.get('address') ?? '' })).words) },
    })
    if (done) await refresh()
  }
  /** @param {any} provider */
  async function editOwn(provider) {
    const done = await ask({
      title: provider.name,
      about: 'Editing this connection affects tasks that use it. Changing the URL or protocol requires a fresh key for protected services.',
      fields: [
        field('own-name', 'Name', { type: 'text', name: 'name', maxlength: 40, required: true, value: provider.name }),
        choice('protocol', 'API protocol', [['openai', 'OpenAI Chat Completions'], ['anthropic', 'Anthropic Messages'], ['gemini', 'Google Gemini']], provider.protocol),
        field('own-address', 'Base URL', { type: 'url', name: 'address', inputmode: 'url', required: true, value: provider.address }),
        field('own-model', 'Model ID (optional)', { type: 'text', name: 'model', maxlength: 200, value: provider.models[0]?.id ?? '' }),
        field('own-key', 'New key, or empty to keep the one from before', { type: 'password', name: 'key', autocomplete: 'new-password' }),
      ],
      action: 'Verify and save',
      submit: async form => { toast((await call('/api/models/own', { id: provider.id, ...Object.fromEntries(form) })).words) },
    })
    if (done) await refresh()
  }
  const addKnown = () => chooseFrom({ title: 'Add a provider', about: 'Which one is it?', options: data.providers.filter((/** @type {any} */ item) => !item.configured && !item.isUsual).map((/** @type {any} */ item) => item.subscriptionAgent ? ['out', item.name, () => go('/settings?page=coding'), { sub: 'Monthly plan via official CLI ($0 API cost)' }] : ['plus', item.name, () => editKnown(item), item.needsKey ? {} : { sub: 'On a computer of yours' }]) })
  /** @param {any} provider */
  const openProvider = provider => chooseFrom({ title: provider.name, options: [
    ['check', 'Test it', () => { toast('Asking…'); return then(() => call('/api/models/test', { id: provider.id })) }],
    ['spark', 'Use it for everything', () => chooseModel(provider, 'all')],
    provider.subscriptionAgent
      ? ['out', 'Manage sign-in', () => go('/settings?page=coding')]
      : ['edit', provider.isOwn ? 'Change it' : provider.needsKey ? 'Change the key' : 'Change the address', () => provider.isOwn ? editOwn(provider) : editKnown(provider)],
    ['trash', 'Remove', async () => {
      if (await ask({ title: `Remove ${provider.name}?`, about: provider.subscriptionAgent ? 'Nyx signs out of this CLI plan. Work that used it goes back to the usual model.' : 'Nyx forgets its key. Work that used it goes back to the usual model.', action: 'Remove', danger: true, submit: () => call('/api/models/remove', { id: provider.id }) })) await refresh()
    }, { danger: true }],
  ] })

  async function privacy() {
    const previous = data.privacy
    const check = (/** @type {string} */ id, /** @type {string} */ title) => h('label', {},
      h('input', { type: 'checkbox', name: id, checked: previous[id] }), ' ', title)
    const saved = await ask({
      title: 'Model privacy',
      about: 'Covers requests through the model gateway, including fallback and Gemini transcription. Direct voice services, search, plugins and coding agents have separate connections.',
      fields: [check('restricted', 'Allow only the following origins'),
        h('label', { for: 'origins' }, 'One origin per line. An empty list in restricted mode stops inference.'),
        h('textarea', { id: 'origins', name: 'origins', rows: 4, dir: 'ltr', spellcheck: 'false', placeholder: 'https://api.deepseek.com', value: previous.origins.join('\n') }),
        check('noAttachments', 'Block requests with attached files'),
        check('noToolResults', 'Block requests containing tool responses'),
        h('p.note', {}, 'These filters use message types. Pasted text and summaries can still include private information.')],
      action: 'Save',
      submit: form => call('/api/models/privacy', { previous, policy: {
        restricted: form.has('restricted'), noAttachments: form.has('noAttachments'), noToolResults: form.has('noToolResults'),
        origins: String(form.get('origins')).split(/\r?\n/).map(s => s.trim()).filter(Boolean),
      } }),
    })
    if (saved) await refresh()
  }

  /** @param {any} item */
  function modelStats(item) {
    const average = item.successful ? '$' + (item.totalUsd / item.successful).toFixed(5) : '—'
    return row({ title: named(item.route), value: average, sub: h('small', {}, item.kind, ' · ', item.effort, ' · ', item.successful + '/' + item.judged, ' · ', item.avgMs + ' ms') })
  }

  /** @param {any} work */
  function assignment(work) {
    const labels = [work.provider]
    if (work.fixed) labels.push(t('No fallback'))
    else if (work.fallbackProvider && work.fallbackProvider !== work.provider) labels.push(t('Backup provider'), work.fallbackProvider)
    const title = work.id === 'architect' ? 'Planner · plan and review' : work.id === 'coder' ? 'Executor · carry out the work' : work.label
    return row({ title, sub: h('small', { dir: 'auto' }, labels.join(' · ')), value: named(work.model), onclick: () => chooseProvider(work) })
  }

  function show() {
    if (privacyOnly) {
      body.replaceChildren(
      group('Model privacy', [
        row({ title: 'Allowed destinations and content', onclick: privacy, sub: data.privacy?.restricted ? 'Restricted' : 'Configured providers' }),
        switchRow({title:'Keep model request history', on:data.recordOrigins, change:async enabled => {
          await call('/api/models/history', {previous:data.recordOrigins, enabled})
          await refresh()
        }}),
        data.activity?.attempts.length ? row({title:'Clear request history', onclick:async () => {
          const cleared = await ask({ title:'Clear request history', about:'Clears this list and the model destination addresses in chat details. Security logs and cost records stay available.', action:'Clear', danger:true, submit:()=>call('/api/models/history',{clear:true}) })
          if (cleared) await refresh()
        }}) : '',
        h('details.model-audit', {}, h('summary', {}, 'Request history'), data.activity?.attempts.length
          ? data.activity.attempts.map((/** @type {any} */ item) => row({
            title: named(item.origin), value: String(item.requests), sub: h('small', {}, item.blocked ? 'Blocked' : 'Attempted', ' · ', item.kinds.join(', '), ' · ', when(item.last)),
          })) : nothing('No model requests yet.')),
      ], { note: 'Up to 4,096 recent attempts over 30 days. No request text is kept here.' }),
      group('Local data', [
        row({title:'Saved keys',href:'/settings?page=keys'}),
        row({title:'Memory',href:'/memory'}),
        row({title:'Backups',href:'/settings?page=backups'}),
      ], {note:'Vault encryption covers saved secrets, attachment originals and library page contents. Protect chat databases, workspace files and browser profiles with disk encryption.'}),
      group('Other connections', [
        row({title:'Voice',href:'/settings?page=voice'}),
        row({title:'Connections',href:'/connections'}),
        row({title:'Network and proxies',href:'/settings?page=way-out'}),
        row({title:'Signed-in devices',href:'/settings?page=devices'}),
      ]))
      return
    }
    const added = data.providers.filter((/** @type {any} */ item) => item.configured && !item.isUsual)
    body.replaceChildren(
      group('Providers', [
        row({ title: 'Add a provider', lead: 'plus', sub: 'Mistral, Kimi, GLM, Qwen, Groq and others', onclick: addKnown }),
        row({ title: 'Custom API provider', lead: 'plus', sub: 'OpenAI, Anthropic or Gemini APIs on your server or a gateway', href: '/settings?page=custom' }),
        ...added.map((/** @type {any} */ item) => row({ title: named(item.name),
          sub: item.isOwn ? named(item.protocol + ' · ' + item.address) : undefined,
          value: data.work.some((/** @type {any} */ task) => task.route.startsWith(item.id + '/')) ? 'In use' : 'Saved', onclick: () => openProvider(item) })),
      ]),
      data.resting.length === 0 ? '' : group('Resting', data.resting.map((/** @type {any} */ item) => row({ title: named(item.name), sub: `Until ${when(item.until)}`, value: 'Use it now', onclick: () => then(() => call('/api/models/resume', { id: item.id })) })), { note: 'Only automatic routes can switch providers during a cooldown.' }),
      group('A model for each kind of work', [
        ...data.work.map(assignment),
        row({ title: 'One model for everything', onclick: () => chooseProvider({ id: 'all', label: 'One model for everything', isUsual: data.work.every((/** @type {any} */ work) => work.isUsual) }) }),
      ], { note: 'For multi-step work, the planner receives the goal, progress and proposed reply. The executor uses conversation context and tools. Choose one model for everything to keep them on the same model. A backup may receive the same context.' }),
      group('Model privacy', [row({ title:'Privacy center', href:'/settings?page=privacy' })]),
      group('Routing and cost', [
        data.activity?.models.length ? h('details.model-audit', {}, h('summary', {}, 'Estimated cost per successful run'), h('p.note', {}, 'Includes failed attempts. Success is inferred from reviews and user feedback over 30 days.'), data.activity.models.map(modelStats)) : '',
        data.insights?.length ? h('details.model-audit', {}, h('summary', {}, 'Long-term route evaluation'), h('p.note', {}, 'Evaluates configured models by success rate, cost and latency after 40 judged runs.'), data.insights.map((/** @type {any} */ item) => row({
          title: item.work,
          value: item.ready ? named(item.selected.model) : `${item.judged}/${item.needed}`,
          sub: h('small', {}, item.ready ? [named(item.selected.model), ' · ', t(THINKS[item.selected.effort] ?? item.selected.effort), ' · ', t(item.selected.reason)] : `${t('Collecting samples')} · ${item.priority}`),
        }))) : '',
        switchRow({ title: 'Automatic routing', on: data.learns, change: on => call('/api/models/learns', { on }) }),
        ...data.lately.map((/** @type {any} */ item) => row({ title: item.work, sub: h('small', {}, named(item.model), ' · ', THINKS[item.effort] ?? item.effort, ' · ', when(item.at), h('br'), item.why) })),
      ], { note: 'Nyx sees how often a second look was content with the work. When a cheaper model or shorter thinking is good enough, Nyx uses that, and when one falls short, the strong model steps in. Nyx rarely tries something out, never with money, messages or a deadline, and never where you chose the model yourself.' }),
    )
  }
  body.append(nothing('Looking…'))
  void refresh()
  return [body]
}
