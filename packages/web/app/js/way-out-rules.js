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
