/** Her way out: which sites go through a proxy of the owner's, and which way everything else goes. */

import { call, callPatiently } from './api.js'
import { ask, chooseFrom, h, say, siteOf, toast, when } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, row, secretField, selectRow } from './parts.js'
import { readRules, withoutProxy, writeRules } from './way-out-rules.js'

/** @typedef {import('./way-out-rules.js').Choice} Choice */

/** @param {() => boolean} isClosed */
export function wayOutPage(isClosed) {
  const body = h('div.stack')
  const command = (/** @type {string} */ line) => h('div.code', {}, h('pre', {}, h('code', {}, line)))
  /** What each way showed when it was tried here. @type {Record<string, string>} */
  const tried = {}

  /** @param {any} data */
  function show(data) {
    if (isClosed()) return
    if (data.state === 'none') { body.replaceChildren(group('', nothing('This works only on a server that runs her with Docker, because only there every other way can be closed.'))); return }
    if (data.state === 'off') {
      body.replaceChildren(
        group('', [row({ title: 'Off', sub: 'Everything goes out directly, with the address of your server.' })], { note: 'When it is on, she, her programs and her browser reach the internet only through a small router on your server. It can send sites that you pick through a proxy of yours. When the proxy is down, those sites stay closed until it is back.' }),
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
        proxies: proxies.map(({ name, kind, host, port, line }) => line === undefined ? { name, kind, host, port } : { name, kind, line }),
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
    const editProxy = async (/** @type {any} */ proxy) => {
      const secret = secretField({ id: 'proxy-line', name: 'line', placeholder: 'host:port:user:password', required: true })
      await ask({
        title: proxy === undefined ? 'Add a proxy' : 'Change this proxy',
        about: 'Paste the line that your provider shows. Only the router on your server keeps it. She never sees it, and it is in no backup.',
        fields: [
          proxy === undefined ? h('div', {}, h('label', { for: 'proxy-name' }, 'A short name'), h('input', { id: 'proxy-name', type: 'text', name: 'name', value: names.includes('proxy') ? '' : 'proxy', pattern: '[a-z0-9][a-z0-9\\-]{0,31}', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', required: true })) : '',
          h('div', {}, h('label', { for: 'proxy-line' }, 'Address and sign-in'), secret.el),
          h('div', {}, h('label', { for: 'proxy-kind' }, 'Kind'), h('select', { id: 'proxy-kind', name: 'kind' }, [['http', 'HTTP'], ['socks5', 'SOCKS5'], ['https', 'HTTPS']].map(([id, name]) => h('option', { value: id, selected: id === proxy?.kind }, name)))),
        ],
        action: 'Save',
        submit: async (form) => {
          const next = { name: proxy?.name ?? String(form.get('name')).trim(), kind: form.get('kind'), line: String(form.get('line')).trim() }
          if (proxy === undefined && names.includes(next.name)) throw new Error('There is a proxy with this name already.')
          delete tried[next.name]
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

    body.replaceChildren(
      group('Ways', [
        row({ title: 'Directly', sub: 'With the address of your server', value: tried.direct || 'Try it', onclick: () => tryIt('direct') }),
        ...data.proxies.map((/** @type {any} */ proxy) => row({
          title: h('span', { dir: 'auto' }, proxy.name), sub: h('small', {}, `${proxy.host} · `, t(howIs(proxy))), value: tried[proxy.name] ?? '',
          onclick: () => chooseFrom({ title: proxy.name, about: proxy.health?.words, options: [
            ['again', 'Try it', () => tryIt(proxy.name), { sub: 'Shows which address a site sees' }],
            ['edit', 'Change', () => editProxy(proxy)],
            ['trash', 'Remove', () => removeProxy(proxy), { danger: true }],
          ] }),
        })),
        row({ title: 'Add a proxy', onclick: () => editProxy(undefined) }),
      ], { note: 'To try a way, the router asks cloudflare.com which address it sees.' }),
      group('What goes where', [
        wayRow('ai', 'AI services', 'Models, and the sign-in pages of their makers. This goes before the rows below'),
        wayRow('browser', 'Her browser', 'Everything that she opens there'),
        wayRow('programs', 'Programs in her workspace', 'What she runs and installs, and her plugins'),
        wayRow('rest', 'All the rest', 'Mail, chat apps, search and alerts too'),
      ], { note: 'When a proxy is down, what goes through it stands still until the proxy is back. It never takes another way.' }),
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
