/** The rules of the way out, as the page shows them and as the router reads them. */

/** @typedef {{ from?: string[], to: string[], via: string }} Rule */
/**
 * What the page shows. An empty way means "like all the rest".
 * @typedef {{ sites: { site: string, via: string }[], browser: string, programs: string, ai: string, rest: string, others: Rule[] }} Choice
 */

/** @param {Rule} rule @param {string} from @param {string} to */
const isFor = (rule, from, to) => (rule.from ?? []).join() === from && rule.to.join() === to

/** Rules that this page doesn't know stand first and stay as they are. @param {Rule[]} rules @returns {Choice} */
export function readRules(rules) {
  /** @type {Choice} */
  const choice = { sites: [], browser: '', programs: '', ai: '', rest: 'stop', others: [] }
  for (const rule of rules) {
    if (isFor(rule, 'browser', '*')) choice.browser = rule.via
    else if (isFor(rule, 'workspace', '*')) choice.programs = rule.via
    else if (isFor(rule, '', 'preset:ai')) choice.ai = rule.via
    else if (isFor(rule, '', '*')) choice.rest = rule.via
    else if ((rule.from ?? []).length === 0 && rule.to.length === 1) choice.sites.push({ site: rule.to[0] ?? '', via: rule.via })
    else choice.others.push(rule)
  }
  return choice
}

/** The first rule that fits counts, so what is most exact comes first. @param {Choice} choice @returns {Rule[]} */
export function writeRules({ sites, browser, programs, ai, rest, others }) {
  return [
    ...others,
    ...sites.map(({ site, via }) => ({ to: [site], via })),
    ...ai === '' ? [] : [{ to: ['preset:ai'], via: ai }],
    ...browser === '' ? [] : [{ from: ['browser'], to: ['*'], via: browser }],
    ...programs === '' ? [] : [{ from: ['workspace'], to: ['*'], via: programs }],
    { to: ['*'], via: rest },
  ]
}

/** What belongs to a proxy that goes away stays closed until the owner picks another way. @param {Choice} choice @param {string} name @returns {Choice} */
export function withoutProxy(choice, name) {
  const other = (/** @type {string} */ via) => via === name ? 'stop' : via
  return {
    sites: choice.sites.map(({ site, via }) => ({ site, via: other(via) })),
    browser: other(choice.browser), programs: other(choice.programs), ai: other(choice.ai), rest: other(choice.rest),
    others: choice.others.map(rule => ({ ...rule, via: other(rule.via) })),
  }
}

/** Never echo an existing secret back into the form or apply it to a different proxy.
 * @param {FormData} form @param {{ name: string, host: string, port: number, kind: string, hasSignIn?: boolean }} [before]
 */
export function proxyFields(form, before) {
  const name = before?.name ?? String(form.get('name') ?? '').trim()
  const kind = String(form.get('kind'))
  const host = String(form.get('host') ?? '').trim()
  const port = Number(form.get('port'))
  const user = String(form.get('user') ?? '')
  const password = String(form.get('password') ?? '')
  const remove = form.has('remove')
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name) || ['direct', 'stop'].includes(name)) throw new Error('Choose a different proxy name.')
  if (!['http', 'https', 'socks5'].includes(kind) || !/^[a-zA-Z0-9._:[\]-]+$/.test(host) || host.split(':').length === 2) throw new Error('Enter only the host or IP address.')
  if (!/^\d{1,5}$/.test(String(form.get('port'))) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Enter a port from 1 to 65535.')
  if (remove && (user || password)) throw new Error('Clear the fields before removing credentials.')
  if (kind !== 'socks5' && user.includes(':')) throw new Error('HTTP usernames cannot contain a colon.')
  if (!user && password) throw new Error('Enter a username.')
  if (before?.hasSignIn && !remove && !user && (host !== before.host || port !== before.port || kind !== before.kind)) {
    throw new Error('Enter new credentials or choose to remove them.')
  }
  return { name, kind, host, port, ...(remove ? { withoutSignIn: true } : user ? { user, password } : {}) }
}
