/** What she can do, each with a switch. What is off is gone for her until it is switched on again. */

import { call } from './api.js'
import { h } from './dom.js'
import { group, nothing, row, switchRow } from './parts.js'

/** @param {() => boolean} isClosed */
export function abilitiesPage(isClosed) {
  const body = h('div.stack')
  /** @param {any[]} all */
  const show = (all) => {
    const line = (/** @type {any} */ item) => switchRow({ title: item.name, sub: item.about, on: item.isOn, change: isOn => call('/api/abilities', { id: item.id, isOn }) })
    body.replaceChildren(
      group('What she can do', all.filter(item => !item.isFixed && !item.startsOff).map(line), { note: 'Switch off what you never want her to do. She then no longer sees it.' }),
      group('Only when you want it', all.filter(item => item.startsOff).map(line), { note: 'Most people need none of these. They switch themselves on when you connect something for them.' }),
      group('Always there', all.filter(item => item.isFixed).map(item => row({ title: item.name, sub: item.about }))),
    )
  }
  void call('/api/abilities').then((data) => { if (!isClosed()) show(data.abilities) }, () => { if (!isClosed()) body.replaceChildren(nothing('This needs a connection.')) })
  return [body]
}
