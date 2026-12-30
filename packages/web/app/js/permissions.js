/** Permissions: one choice for everything, and the owner's own for each kind of step. */

import { OfflineError, call, load } from './api.js'
import { ask, buzz, h, say, toast } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, selectRow } from './parts.js'
import { workspacePart } from './workspace.js'

/** @type {Record<string, string>} */
const CHOICES = { allow: 'Allow', ask: 'Ask first', deny: 'Block' }

/** @param {() => boolean} isClosed */
export function permissionsPage(isClosed) {
  const body = h('div.stack')

  /** @param {any} data */
  function show({ active, presets, groups }) {
    // Keep explicit denials in place and make exceptions visible when the mode changes.
    const overrides = h('p.note')
    function describeOverrides() {
      const labels = groups.filter((/** @type {any} */ item) => item.isOwn).map((/** @type {any} */ item) => t(item.label))
      overrides.hidden = labels.length === 0
      overrides.textContent = [t('Custom rules take priority'), ...labels].join(' · ')
    }
    describeOverrides()
    let saving = false
    const choose = async (/** @type {any} */ preset) => {
      if (saving || preset.id === active) return
      saving = true
      const controls = /** @type {Array<HTMLSelectElement|HTMLButtonElement>} */ (Array.from(body.querySelectorAll('button:enabled, select:enabled')))
      for (const control of controls) control.disabled = true
      body.setAttribute('aria-busy', 'true')
      const take = () => call('/api/autonomy/preset', { id: preset.id })
      try {
        if (preset.id === 'full-access') {
          if (!await ask({ title: 'Allow full access?', about: preset.warning, action: 'Full access', danger: true, submit: take })) return
        } else await take()
        buzz()
        toast('Saved')
        await refresh()
        const chosen = /** @type {any} */ (body.querySelector('[aria-checked=true]'))
        chosen?.focus()
      } catch (error) { say(error) } finally {
        saving = false
        for (const control of controls) control.disabled = false
        body.removeAttribute('aria-busy')
      }
    }
    body.replaceChildren(
      h('section.group', {}, h('div.card', { role: 'radiogroup', 'aria-label': 'Approval mode' }, presets.map((/** @type {any} */ preset) =>
        h('button.row', { type: 'button', role: 'radio', 'aria-checked': String(preset.id === active), onclick: () => choose(preset) }, h('span.main', {}, h('b', {}, preset.label), h('small', {}, preset.summary)), h('span.pickmark')))),
      active === '' ? h('p.note', {}, 'You chose none of these yet, so what stands below counts.') : '', h('p.note', {}, 'A few dangerous commands stay blocked either way.'), overrides),
      group('Your own choice for each kind of step', groups.map((/** @type {any} */ item) => selectRow({
        title: item.label,
        sub: item.id === 'commands'
          ? [item.mayAlways ? '' : t('Workspace isolation is off'), t('Workspace file edits'), t(CHOICES[item.workspaceEdits] ?? 'Ask first')].filter(Boolean).join(' · ')
          : item.id === 'devices' ? 'Approve apps and time once per session. Reusing the same session does not extend it.' : item.id === 'money' ? 'Payments always require approval unless you block them.' : !item.mayAlways ? 'Workspace isolation is off' : '',
        options: [['', `${t(active === '' ? 'Default' : 'Preset')} · ${t(CHOICES[item.usual] ?? '')}`], ...Object.entries(CHOICES).filter(([id]) => id !== 'allow' || item.mayAlways)],
        value: item.isOwn ? item.choice : '',
        change: async value => {
          await call('/api/nyx/policy', { id: item.id, choice: value })
          item.isOwn = value !== ''
          describeOverrides()
          if (item.id === 'commands') await refresh()
        },
      })), { note: 'Individual rules survive mode changes. Choose the first option to follow the mode again. Sensitive actions can still require confirmation.' }),
    )
  }
  async function refresh() {
    try {
      await load('/api/autonomy/presets', (data) => { if (!isClosed()) show(data) })
    } catch (error) {
      if (!(error instanceof OfflineError)) say(error)
      else if (body.childElementCount === 0) body.append(nothing('This needs a connection the first time.'))
    }
  }
  void refresh()
  return [body, workspacePart(isClosed)]
}
