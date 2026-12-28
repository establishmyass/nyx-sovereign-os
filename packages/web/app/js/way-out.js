/** Her way out: which sites go through a proxy of the owner's, and which way everything else goes. */

import { call, callPatiently } from './api.js'
import { ask, chooseFrom, go, h, say, siteOf, toast, when } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, row, secretField, selectRow } from './parts.js'
import { proxyFields, readRules, withoutProxy, writeRules } from './way-out-rules.js'

/** @typedef {import('./way-out-rules.js').Choice} Choice */
/** @typedef {{ door: 'browser' | 'workspace', id: string, name: string, via: string, needsReview?: boolean }} RouteTarget */

/** @param {() => boolean} isClosed */
export function wayOutPage(isClosed) {
  const params = new URLSearchParams(location.search)
  const query = params.has('coding') ? 'coding' : 'bot'
  const selected = params.get(query)
  const body = h('div.stack')
  const command = (/** @type {string} */ line) => h('div.code', {}, h('pre', {}, h('code', {}, line)))
  /** What each way showed when it was tried here. @type {Record<string, string>} */
  const tried = {}

  /** @param {any} data */
  function show(data) {
    if (isClosed()) return
    if (data.state === 'none') { body.replaceChildren(group('', nothing('This deployment does not support isolated outbound routing.'))); return }
    if (data.state === 'off') {
      body.replaceChildren(
        group('', [row({ title: 'Off', sub: 'Dedicated routes are paused. Other traffic uses the server address.' })], { note: 'Route selected traffic through a proxy. If the proxy goes offline, that traffic stops.' }),
        h('section.group', {}, h('div.label', {}, h('h2', {}, 'Turn it on')), h('p.note', {}, 'Only you can do that, on the server. Sign in there with SSH and run this.'), command('nyx egress on')))
      return
    }
    if (data.state === 'away' || !data.ready) {
      const isBroken = data.state === 'on' && !/nyx egress on/.test(data.problem ?? '')
      body.replaceChildren(
        group('', [row({ title: 'Nothing goes out right now', sub: data.problem ?? '' })]),
        isBroken
          ? h('section.group', {}, h('p.note', {}, 'With this, on the server, you begin again. It asks for your proxy, and the old settings stay in a second file.'), command('nyx egress reset'))
          : h('section.group', {}, h('p.note', {}, 'This shows why, on the server:'), command('nyx logs egress')))
      return
    }

    const choice = readRules(data.rules)
    /** @param {Choice} next @param {any[]} [proxies] */
    const save = async (next, proxies = data.proxies) => {
      show(await call('/api/way-out', {
        rules: writeRules(next),
        proxies: proxies.map(({ name, kind, host, port, user, password, withoutSignIn }) => ({ name, kind, host, port, user, password, withoutSignIn })),
      }))
    }
    const names = data.proxies.map((/** @type {any} */ proxy) => proxy.name)
    /** @type {[string, string][]} */
    const ways = [['direct', 'Directly'], ...names.map((/** @type {string} */ name) => /** @type {[string, string]} */ ([name, name])), ['stop', 'Not at all']]
    const wayRow = (/** @type {'browser' | 'programs' | 'ai' | 'rest'} */ what, /** @type {string} */ title, /** @type {string} */ sub) =>
      selectRow({ title, sub, options: what === 'rest' ? ways : [['', 'Like all the rest'], ...ways], value: choice[what], change: via => save({ ...choice, [what]: via }) })

    const tryIt = async (/** @type {string} */ via) => {
      tried[via] = t('Trying…')
      show(data)
      try {
        const seen = await callPatiently('/api/way-out/try', { via })
        tried[via] = [seen.address, seen.country].filter(Boolean).join(', ')
      } catch (error) {
        tried[via] = ''
        say(error)
      }
      await refresh()
    }
    /** @param {RouteTarget} target @param {string} via @param {object} [proxy] */
    const bind = async (target, via, proxy) => {
      const { door, id } = target
      show(await callPatiently('/api/way-out/binding', { door, id, via, ...(proxy ? { proxy } : {}) }))
    }
    const editProxy = async (/** @type {any} */ proxy, /** @type {RouteTarget | undefined} */ target = undefined) => {
      const secret = secretField({ id: 'proxy-password', name: 'password', maxlength: 255 })
      const field = (/** @type {string} */ key, /** @type {string} */ label, /** @type {object} */ props) => h('div', {},
        h('label', { for: 'proxy-' + key }, label), h('input', { id: 'proxy-' + key, type: 'text', name: key, autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', ...props }))
      await ask({
        title: proxy === undefined ? 'Add a proxy' : 'Change this proxy',
        about: proxy?.hasSignIn ? 'Leave both fields empty to keep credentials for this endpoint only. Enter new credentials if the endpoint changes.' : 'Credentials are optional and stored only by the router.',
        fields: [
          proxy === undefined ? field('name', 'A short name', { value: names.includes('proxy') ? '' : 'proxy', pattern: '[a-z0-9][a-z0-9\\-]{0,31}', required: true }) : '',
          h('div', {}, h('label', { for: 'proxy-kind' }, 'Protocol'), h('select', { id: 'proxy-kind', name: 'kind' }, [['http', 'HTTP'], ['socks5', 'SOCKS5'], ['https', 'HTTPS']].map(([id, name]) => h('option', { value: id, selected: id === proxy?.kind }, name)))),
          field('host', 'Host or IP address', { required: true, placeholder: 'proxy.example.com', value: proxy?.host ?? '', maxlength: 255 }),
          field('port', 'Port', { required: true, type: 'number', inputmode: 'numeric', min: 1, max: 65535, value: proxy?.port ?? '' }),
          field('user', 'Username', { maxlength: 255 }),
          h('div', {}, h('label', { for: 'proxy-password' }, 'Password'), secret.el),
          proxy?.hasSignIn ? h('label.row', {}, h('input', { type: 'checkbox', name: 'remove' }), 'Remove saved credentials') : '',
        ],
        action: 'Save',
        submit: async (form) => {
          const next = proxyFields(form, proxy)
          if (proxy === undefined && names.includes(next.name)) throw new Error('There is a proxy with this name already.')
          delete tried[next.name]
          if (target) { await bind(target, next.name, next); return }
          await save(choice, proxy === undefined ? [...data.proxies, next] : data.proxies.map((/** @type {any} */ item) => item.name === proxy.name ? next : item))
        },
      })
    }
    const removeProxy = (/** @type {any} */ proxy) => ask({
      title: 'Remove this proxy?', about: 'What goes through it now stays closed until you pick another way for it.', action: 'Remove', danger: true,
      submit: () => save(withoutProxy(choice, proxy.name), data.proxies.filter((/** @type {any} */ item) => item.name !== proxy.name)),
    })
    const howIs = (/** @type {any} */ { health }) => health === undefined ? 'Not used yet' : health.works ? 'Works' : `Down since ${when(Date.parse(health.since))}`
    const addSite = () => ask({
      title: 'Add a site',
      about: 'Everything below it goes the same way. For example, example.com also means www.example.com.',
      fields: [
        h('div', {}, h('label', { for: 'site' }, 'Site'), h('input', { id: 'site', type: 'text', name: 'site', inputmode: 'url', placeholder: 'example.com', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', required: true })),
        h('div', {}, h('label', { for: 'site-way' }, 'Its way'), h('select', { id: 'site-way', name: 'via' }, ways.map(([id, name]) => h('option', { value: id, selected: id === (names[0] ?? 'direct') }, name)))),
      ],
      action: 'Add',
      submit: async (form) => {
        const site = siteOf(String(form.get('site')).trim())
        if (site === '') throw new Error('Type only the site, for example example.com.')
        await save({ ...choice, sites: [{ site, via: String(form.get('via')) }, ...choice.sites.filter(item => item.site !== site)] })
      },
    })

    /** @type {RouteTarget[]} */
    const targets = data.targets ?? []
    /** @type {[string, string][]} */
    const routes = [['', 'Use default rules'], ...names.map((/** @type {string} */ name) => /** @type {[string, string]} */ ([name, name])), ['stop', 'Not at all']]
    /** @param {RouteTarget} target */
    const openRoute = target => go(`/settings?page=way-out&${target.door === 'browser' ? 'bot' : 'coding'}=${encodeURIComponent(target.id)}`)
    /** @param {'browser' | 'workspace'} door */
    const assignments = door => targets.filter(target => target.door === door).map(target => row({
      title: target.name, value: target.needsReview ? 'Check route' : target.via === 'stop' ? 'Not at all' : target.via || 'Use default rules', onclick: () => openRoute(target),
    }))
    if (selected !== null) {
      const target = targets.find(item => item.door === (query === 'bot' ? 'browser' : 'workspace') && item.id === selected)
      if (!target) { body.replaceChildren(nothing('This network profile is unavailable.')); return }
      body.replaceChildren(group(query === 'bot' ? 'Browser proxy' : 'Coding agent proxy', [
        selectRow({ title: target.name, label: 'Assign a proxy', options: routes, value: target.via, change: via => bind(target, via) }),
        ...(target.needsReview ? [row({ title: 'Confirm this route', sub: 'Connections are paused. Confirm the displayed route or choose a different one.', onclick: () => bind(target, target.via) })] : []),
        row({ title: 'Add a proxy and use it here', lead: 'plus', onclick: () => editProxy(undefined, target) }),
        ...(!target.via || target.via === 'stop' ? [] : [row({ title: 'Test proxy', value: tried[target.via] ?? '', onclick: () => tryIt(target.via) })]),
      ], { note: query === 'bot' ? 'Changing the route closes only this browser. Its sign-ins stay saved.' : 'Applies to new connections for this coding agent. Finish active work and sign-in before changing it.' }),
      group('', [row({ title: 'Network and proxies', href: '/settings?page=way-out' })]))
      return
    }

    body.replaceChildren(
      group('Ways', [
        row({ title: 'Directly', sub: 'With the address of your server', value: tried.direct || 'Try it', onclick: () => tryIt('direct') }),
        ...data.proxies.map((/** @type {any} */ proxy) => row({
          title: h('span', { dir: 'auto' }, proxy.name), sub: h('small', {}, `${proxy.host} · `, t(howIs(proxy))), value: tried[proxy.name] ?? '',
          onclick: () => chooseFrom({ title: proxy.name, about: proxy.health?.words, options: [
            ['again', 'Try it', () => tryIt(proxy.name), { sub: 'Shows which address a site sees' }],
            ['edit', 'Change', () => editProxy(proxy)],
            ['trash', 'Remove', () => targets.some(target => target.via === proxy.name)
              ? toast('Assign a different route to each browser or coding agent using this proxy first.')
              : removeProxy(proxy), { danger: true }],
          ] }),
        })),
        row({ title: 'Add a proxy', onclick: () => editProxy(undefined) }),
      ], { note: 'To try a way, the router asks cloudflare.com which address it sees.' }),
      group('What goes where', [
        wayRow('ai', 'AI services', 'Models, and the sign-in pages of their makers. This goes before the rows below'),
        wayRow('browser', 'Browser', 'Web pages and downloads'),
        wayRow('programs', 'Workspace', 'Programs and plugins'),
        wayRow('rest', 'All the rest', 'Mail, chat apps, search and alerts too'),
      ], { note: 'When a proxy is down, what goes through it stands still until the proxy is back. It never takes another way.' }),
      targets.length ? group('Bot browsers', assignments('browser'), { note: 'Each Bot keeps separate site data and sign-ins.' }) : '',
      assignments('workspace').length ? group('Coding agents', assignments('workspace')) : '',
      group('Sites of their own', [
        ...choice.sites.map(({ site, via }) => selectRow({ title: site, options: [...ways, ['remove', 'Remove']], value: via, change: next => save({ ...choice, sites: choice.sites.flatMap(item => item.site !== site ? [item] : next === 'remove' ? [] : [{ site, via: next }]) }) })),
        row({ title: 'Add a site', onclick: addSite }),
      ]),
      data.last.length === 0 ? '' : group('Stayed closed lately', data.last.slice(-10).reverse().map((/** @type {any} */ item) => row({ title: h('span', { dir: 'auto' }, item.host), sub: item.words, value: when(Date.parse(item.at)) }))),
    )
  }
  const refresh = async () => {
    try { show(await call('/api/way-out')) } catch (error) { if (!isClosed() && body.childElementCount === 0) body.replaceChildren(nothing('This needs a connection.')); else toast(String(error instanceof Error ? error.message : error)) }
  }
  void refresh()
  return [body]
}
