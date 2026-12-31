/** Permissions: one choice for everything, and the owner's own for each kind of step. */

import { OfflineError, call, load } from './api.js'
import { ask, buzz, h, say, toast } from './dom.js'
import { locale, t } from './i18n.js'
import { group, nothing, row, selectRow } from './parts.js'
import { workspacePart } from './workspace.js'

/** @type {Record<string, string>} */
const CHOICES = { allow: 'Allow', ask: 'Ask first', deny: 'Block' }

/** @param {() => boolean} isClosed */
export function permissionsPage(isClosed) {
  const body = h('div.stack')

  let bot = 'app-main'
  let expiry = 0
  /** @param {any} data */
  function show({ active, presets, groups, offlineCommands, workScope, bots = [] }) {
    // Keep explicit denials in place and make exceptions visible when the mode changes.
    const overrides = h('div.note', { 'aria-live': 'polite' })
    function describeOverrides() {
      const rules = groups.filter((/** @type {any} */ item) => item.isOwn)
      overrides.hidden = rules.length === 0
      overrides.replaceChildren(h('div', {}, 'Custom rules take priority'), ...rules.map((/** @type {any} */ item) =>
        h('div', {}, h('b', {}, CHOICES[item.choice] ?? 'Ask first'), ' · ', item.label)))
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
    const scope = h('div')
    function showScope() {
      clearTimeout(expiry)
      if (!workScope) return
      const target = workScope.target
      if (!target) {
        scope.replaceChildren(group('Workspace access', [row({
          title: 'Temporary access unavailable',
          sub: offlineCommands ? 'A custom command rule takes priority.' : 'An isolated workspace with offline commands is required.',
        })]))
        return
      }
      const options = [['app-main','Nyx'], ...bots.map((/** @type {any} */ b) => ['app-with-' + b.id + '--main', b.name])]
      if (!options.some(([id]) => id === bot)) bot = 'app-main'
      const grants = workScope.grants.filter((/** @type {any} */ g) => g.expiresAt > Date.now())
      if (grants.length) expiry = window.setTimeout(() => { if (!isClosed()) showScope() }, Math.max(100, Math.min(...grants.map((/** @type {any} */ g) => g.expiresAt)) - Date.now() + 50))
      /** @param {string} sessionId @param {number} hours */
      async function set(sessionId,hours) {
        try {
          const send = () => call('/api/autonomy/scope', { action: hours ? 'grant' : 'revoke', sessionId, hours, workspaceId: target.workspaceId })
          if (!hours) await send()
          else if (!await ask({
            title: hours === 1 ? 'Allow for 1 hour?' : 'Allow for 8 hours?',
            about: h('div.stack', {}, h('b',{},options.find(([id])=>id===sessionId)?.[1]), h('code',{dir:'auto'},target.root),
              h('p',{},'This bot and its live workers can change or delete files and run offline commands in this folder. All requests here share access until it ends.'),
              h('p',{},'Covers pending local steps too. Revoke in Settings → Permissions.'),
              h('p',{},'Connected commands and external changes require separate review. Public searches and model calls still use the network.')),
            action: 'Allow workspace access', submit:send,
          })) return
          toast(hours ? 'Workspace access granted' : 'Workspace access ended')
          await refresh()
        } catch(error) { say(error); await refresh() }
      }
      const granted = grants.some((/** @type {any} */ g)=>g.sessionId===bot)
      scope.replaceChildren(group('Workspace access', [
        row({title:'Server folder',sub:h('small',{dir:'auto'},target.root)}),
        ...(bots.length ? [selectRow({title:'Bot',options,value:bot,quiet:true,change:id=>{bot=id;showScope()}})] : []),
        ...grants.map((/** @type {any} */ g)=>row({
          title: options.find(([id])=>id===g.sessionId)?.[1] ?? g.sessionId,
          sub: t('Access ends at') + ' ' + new Date(g.expiresAt).toLocaleString(locale(), {dateStyle:'medium',timeStyle:'short'}),
          end:h('button',{type:'button',onclick:()=>set(g.sessionId,0)},'Revoke'),
        })),
        ...(granted ? [h('p.note',{},'This bot can edit files and run offline commands here. Network commands and external changes need separate review.')] : [row({title:'Allow offline work',sub:'Edit files and run foreground commands without repeated prompts.',
          end:h('div.scope-time',{},h('button',{type:'button',onclick:()=>set(bot,1)},'1 hour'), h('button',{type:'button',onclick:()=>set(bot,8)},'8 hours'))})]),
      ], {note:'Access ends on restart or permission changes. Revoking restores the selected rules for new steps. Use Stop to interrupt work in progress.'}))
    }
    showScope()
    body.replaceChildren(
      h('section.group', {}, h('div.card', { role: 'radiogroup', 'aria-label': 'Approval mode' }, presets.map((/** @type {any} */ preset) =>
        h('button.row', { type: 'button', role: 'radio', 'aria-checked': String(preset.id === active), onclick: () => choose(preset) }, h('span.main', {}, h('b', {}, preset.label), h('small', {}, preset.summary)), h('span.pickmark')))),
      active === '' ? h('p.note', {}, 'You chose none of these yet, so what stands below counts.') : '', h('p.note', {}, 'A few dangerous commands stay blocked either way.'), overrides),
      offlineCommands ? h('p.note', {}, 'Foreground commands run offline in the workspace by default. Network and background jobs can require separate approval.') : '',
      scope,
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
          item.choice = item.isOwn ? value : item.usual
          describeOverrides()
          await refresh()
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
