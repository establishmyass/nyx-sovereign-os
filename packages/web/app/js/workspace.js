/** What keeps her programs away from the owner's files and keys, and which folders on this computer they may see. */

import { call } from './api.js'
import { ask, h, say, toast } from './dom.js'
import { group, row } from './parts.js'

/** @typedef {{ path: string, mayChange: boolean }} Folder */
/** @typedef {{ kind: 'container' | 'walls' | 'open', problem: string, root: string, folders: Folder[] }} View */

/** @param {() => boolean} isClosed */
export function workspacePart(isClosed) {
  const place = h('div.stack')
  /** @param {View} view */
  function show({ kind, problem, root, folders }) {
    if (kind === 'container' && problem === '') {
      place.replaceChildren(group('Workspace programs', [row({ title: 'In a container of their own', sub: 'From there they reach the internet, and nothing of yours: no file, no key, not your network and not Nyx.' })]))
      return
    }
    if (kind !== 'walls') {
      place.replaceChildren(group('Workspace programs', [row({ title: 'Workspace isolation is off', sub: h('small', {}, problem) })],
        { note: 'A program could read your files and stored keys. So Nyx asks before each command, and before Nyx looks at or changes anything outside the workspace folder. "Always" doesn\'t count for these two.' }))
      return
    }
    const change = async (/** @type {() => Promise<View>} */ work) => { try { const now = await work(); if (!isClosed()) show(now) } catch (error) { say(error) } }
    const takeAway = (/** @type {Folder} */ { path }) => change(async () => {
      const isSure = await ask({ title: 'Disconnect this folder?', about: h('p', { dir: 'auto' }, path), action: 'Take it away', danger: true, submit: () => undefined })
      return isSure ? call('/api/workspace/folder/remove', { path }) : { kind, problem, root, folders }
    })
    const add = () => change(async () => {
      /** @type {View | undefined} */
      let now
      await ask({
        title: 'Connect a folder', about: 'Nyx programs can then read everything in it, and they reach the internet. What Nyx runs there now ends.',
        fields: [
          h('div', {}, h('label', { for: 'folder-path' }, 'Folder on this computer'), h('input', { id: 'folder-path', name: 'path', type: 'text', required: true, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: '/home/you/Documents' })),
          h('label.check', {}, h('input', { type: 'checkbox', name: 'change' }), h('span', {}, 'Nyx may also change and delete files in it.')),
        ],
        action: 'Allow access', submit: async (form) => { now = await call('/api/workspace/folder', { path: String(form.get('path')).trim(), mayChange: form.has('change') }) },
      })
      if (now !== undefined) toast('Folder connected.')
      return now ?? { kind, problem, root, folders }
    })
    place.replaceChildren(
      group('Workspace programs', [row({ title: 'Behind walls on this computer', sub: problem === '' ? 'They reach the internet, and nothing of yours: no file, no key, not your network and not Nyx.' : h('small', {}, problem) }), row({ title: 'Workspace folder', sub: h('small', { dir: 'auto' }, root) })],
        { note: 'What lies in the workspace folder can be changed by Nyx. If you start something from there yourself, it runs with your own rights.' }),
      group('Folders that you let them see', [
        ...folders.map(folder => row({ title: h('span', { dir: 'auto' }, folder.path), sub: folder.mayChange ? 'To read and change' : 'Only to read', onclick: () => takeAway(folder), label: folder.path })),
        row({ title: 'Connect a folder', lead: 'plus', onclick: add }),
      ]))
  }
  void call('/api/workspace').then((view) => { if (!isClosed()) show(view) }).catch(say)
  return place
}
