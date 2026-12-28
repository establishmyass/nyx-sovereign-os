/** What she remembers, for the owner to read, change and add to. */

import { OfflineError, call, load } from './api.js'
import { ask, chooseFrom, h, icon, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import { learnedGroup } from './learned.js'
import { memoryFiles } from './memory-files.js'
import { nothing } from './parts.js'
import { earlierButton, goneRow } from './versions.js'

/** @type {Record<string, string>} */
const KINDS = { identity: 'About you', preference: 'What you like', goal: 'Goal', relationship: 'People', project: 'Project', routine: 'Routine', episodic: 'What happened', knowledge: 'Good to know' }

/** The other folders of the tree. @type {Record<string, string>} */
const FOLDERS = { promises: 'Promised', 'promises/kept': 'Promises that were kept', relations: 'Who belongs to whom', things: 'People and things' }

/** What stands under one: its kind, and whether it is always in mind. @param {{ category?: string, pinned?: boolean }} memory */
const about = ({ category = '', pinned }) => [t(KINDS[category] ?? category), pinned ? t('Always in mind') : ''].filter(Boolean).join(' · ')

/** @param {Blob} blob @returns {Promise<string>} */
const toBase64 = blob => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result).replace(/^[^,]*,/, ''))
  reader.onerror = () => reject(reader.error)
  reader.readAsDataURL(blob)
})

/** One line for each thing, as other assistants write them down when they are asked what they know. @param {string} text */
export function splitMemories(text) {
  return [...new Set(text.split(/\r?\n/)
    .filter(line => !/^\s*(?:#{1,6}\s|```|---+\s*$|\|)/.test(line))
    .map(line => line.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, '').replace(/^\[[^\]]{0,40}\]\s*[-–:]?\s*/, '').replace(/\*\*/g, '').trim())
    .filter(line => line.length > 3 && !line.endsWith(':')))]
}

/** What to ask another assistant for. */
const QUESTION = 'Write down everything that you remember about me, one fact on each line, without headings.'

/** A file may have the same name as several earlier copies. Only the owner can choose which one to replace.
 * @param {File} file */
async function saveDocument(file) {
  const data = { filename: file.name, mimeType: file.type, dataBase64: await toBase64(file) }
  const info = await call('/api/memories/document', { ...data, preview: true })
  return ask({
    title: 'Import document',
    about: h('div.stack', {},
      h('b', { dir: 'auto' }, info.filename),
      h('p', {}, 'Extracted characters', ' · ', String(info.chars), ' · ', 'Coverage', ' ', String(info.coverage), '%'),
      h('p.note', {}, 'Only extracted text is saved. Images and formatting may be missing.')),
    fields: [
      info.previous.length === 0 ? '' : h('div.card.checks', {},
        h('label.row', {}, h('input', { type: 'radio', name: 'replaceId', value: '', checked: true }), h('span.main', {}, 'Add a separate copy')),
        info.previous.map((/** @type {any} */ item) => h('label.row', {},
          h('input', { type: 'radio', name: 'replaceId', value: item.documentId }),
          h('span.main', {}, h('b', {}, item.shared ? 'Replace and share with all bots' : 'Replace this copy'), h('small', {}, when(item.updatedAt), ' · ', item.documentId.slice(0, 8)),
            h('span', { dir: 'auto' }, item.beginning))))),
    ],
    action: 'Import',
    submit: form => {
      const replaceId = form.get('replaceId')
      const allowSharedReplacement = info.previous.some((/** @type {any} */ item) => item.documentId === replaceId && item.shared)
      return call('/api/memories/document', { ...data, replaceId, allowSharedReplacement })
    },
  })
}

/** @param {() => unknown} [done] */
export async function importMemories(done) {
  const file = h('input', { type: 'file', hidden: true, accept: '.txt,.md,.csv,.json,.pdf,.docx,.xlsx,.pptx', onchange: async (/** @type {any} */ event) => {
    const [chosen] = event.target.files
    event.target.value = ''
    if (chosen === undefined) return
    try {
      if (chosen.size > 6_291_456) throw new Error('This file exceeds 6 MB. Nothing was saved (0%).')
      if (/\.(?:txt|md)$/i.test(chosen.name)) {
        let whole = false
        await chooseFrom({ title: 'Import memories', options: [
          ['list', 'Review one fact per line', async () => { text.value = await chosen.text() }],
          ['file', 'Import document', () => { whole = true }],
        ] })
        if (!whole) return
      }
      if (!await saveDocument(chosen)) return
      toast(`Imported "${chosen.name}".`)
      await done?.()
      text.closest('dialog').close()
    } catch (error) { say(error) }
  } })
  const text = h('textarea', { name: 'text', rows: 8, placeholder: 'One thing on each line', 'aria-label': 'Memory text' })
  /** @type {string[]} */
  let lines = []
  const read = await ask({
    title: 'Import memories',
    about: h('p', {}, 'Ask your other assistant: ', h('q', {}, QUESTION), ' Then paste the answer here.'),
    fields: [text, h('button.plain', { type: 'button', onclick: () => file.click() }, icon('file'), 'Open a file or a document'), file],
    action: 'Continue',
    submit: () => {
      lines = splitMemories(text.value)
      if (lines.length === 0) throw new Error('Paste something first.')
      if (lines.length > 300) throw new Error('Choose up to 300 lines or import a document. Nothing was saved (0%).')
      if (lines.some(line => line.length > 2000)) throw new Error('Each line can have up to 2,000 characters. Nothing was saved (0%).')
    },
  })
  if (!read) return
  const saved = await ask({
    title: lines.length === 1 ? 'Remember this?' : `Remember these ${lines.length} things?`,
    fields: [h('div.card.checks', {}, lines.map((line, i) => h('label.row', {}, h('input', { type: 'checkbox', name: `line-${i}`, checked: true }), h('span.main', { dir: 'auto' }, line))))],
    action: 'Remember',
    submit: async (form) => {
      const { count } = await call('/api/memories/import', { lines: lines.filter((_line, i) => form.get(`line-${i}`) !== null) })
      toast(count === 1 ? 'Memory saved.' : `Saved memories: ${count} things.`)
    },
  })
  if (saved) await done?.()
}

/** What stands above a part of the tree: its kind, and for whom it is. @param {{ kind: string, onlyFor: string[] }} folder */
const titleOf = ({ kind, onlyFor }) => [t(FOLDERS[kind] ?? KINDS[kind] ?? kind), onlyFor.length === 0 ? '' : t(`Only ${onlyFor.join(', ')}`)].filter(Boolean).join(' · ')

export function memorySide() {
  let closed = false
  let count = 0
  /** @type {any} */
  let tree = { folders: [], family: [] }
  const list = h('div.stack')
  const search = h('input', { type: 'search', placeholder: 'Search memory', 'aria-label': 'Search memory' })
  const field = h('label.search', { hidden: true }, icon('search'), search)

  /** @param {any} item @param {string} [small] */
  const line = ({ id, line: words, address, memory }, small = memory?.pinned === true ? t('Always in mind') : '') => h('button.row', { type: 'button', onclick: () => { void (memory === undefined ? letGo({ id, words, address }) : open(memory, address)) } },
    h('span.main', {}, h('b', { dir: 'auto' }, memory?.content ?? words), small === '' ? '' : h('small', {}, small)), icon('arrow'))

  /** One folder of the tree. @param {any} folder */
  const part = (folder) => {
    const rows = h('div.card')
    /** @param {any[]} items */
    const draw = (items) => {
      rows.replaceChildren(...items.map(item => line(item)))
      if (folder.count > items.length) rows.append(items.length > folder.items.length ? h('p.none', {}, 'These are the newest. Search for the others.') : h('button.row.more', { type: 'button', onclick: async () => {
        try { draw((await call(`/api/memory/folder?at=${encodeURIComponent(folder.folder)}`)).items) } catch (error) { say(error) }
      } }, `Show all ${folder.count}`))
    }
    draw(folder.items)
    return h('section.group', {}, h('div.label', {}, h('h3', {}, titleOf(folder)), h('small', {}, String(folder.count))), rows)
  }
  const read = async () => {
    const mine = count += 1
    const words = search.value.trim()
    try {
      if (words !== '') {
        const { memories } = await call(`/api/memories?q=${encodeURIComponent(words)}`)
        if (closed || mine !== count) return
        list.replaceChildren(h('div.card', {}, memories.map((/** @type {any} */ memory) => line({ id: memory.id, memory }, about(memory))), memories.length === 0 ? nothing('Nothing found.') : ''))
        return
      }
      await load('/api/memory/tree', (next) => {
        if (closed || mine !== count) return
        tree = next
        field.hidden = tree.folders.reduce((/** @type {number} */ sum, /** @type {any} */ folder) => sum + folder.count, 0) <= 8
        list.replaceChildren(...tree.folders.length === 0 ? [h('div.card', {}, nothing('No saved memories.'))] : tree.folders.map(part))
        files.draw(tree)
      })
    } catch (error) {
      if (error instanceof OfflineError) { if (list.childElementCount === 0) list.replaceChildren(h('div.card', {}, nothing('Connect to the server to load memory.'))) }
      else say(error)
    }
  }
  const again = async () => { await read(); await gone.refresh(); await othersGone.refresh() }

  /** Who knows it, when there are helpers to choose from. @param {any} memory */
  const whoKnows = (memory) => {
    const scope = memory?.scope ?? 'private:primary'
    const options = [['shared', t('Everybody')], ...tree.family.map((/** @type {any} */ { id, name }) => [`private:${id}`, t(`Only ${name}`)])]
    if (!options.some(([id]) => id === scope)) options.push([scope, t(`Only ${scope.replace(/^\w+:/, '').split('+').map((/** @type {string} */ id) => tree.family.find((/** @type {any} */ one) => one.id === id)?.name ?? id).join(', ')}`)])
    return tree.family.length < 2 && scope === 'shared' ? '' : h('select', { name: 'scope', 'aria-label': 'Who knows it' }, options.map(([id, label]) => h('option', { value: id, selected: id === scope }, label)))
  }
  /** @param {any} [memory] @param {string} [address] */
  const open = async (memory, address) => {
    /** @type {(() => Promise<boolean>) | undefined} */
    let next
    const done = await ask({
      title: memory === undefined ? 'Add memory' : 'Change this memory',
      fields: [
        h('textarea', { name: 'content', rows: 4, maxlength: 2000, required: true, 'aria-label': 'Memory text', value: memory?.content ?? '' }),
        h('select', { name: 'category', 'aria-label': 'Kind' }, Object.entries(KINDS).map(([id, label]) => h('option', { value: id, selected: id === (memory?.category ?? 'preference') }, label))),
        whoKnows(memory),
        h('label.check', {}, h('input', { type: 'checkbox', name: 'pinned', checked: memory?.pinned === true }), h('span', {}, 'Always keep it in mind')),
        address === undefined ? '' : h('p.note', { dir: 'auto' }, address),
        memory === undefined ? '' : earlierButton('memory', memory.id, again, about),
        memory === undefined ? '' : h('button.plain.danger', { type: 'button', onclick: (/** @type {any} */ event) => {
          next = () => ask({ title: 'Forget this?', about: h('p', {}, h('q', { dir: 'auto' }, memory.content), ' ', 'You can bring it back for 30 days.'), fields: [h('p.note', {}, 'Nyx will stop using this memory. Original chats and backups remain. Other services may retain earlier requests.')], action: 'Forget', danger: true, submit: () => call('/api/memories/forget', { id: memory.id }) })
          event.target.closest('dialog').close()
        } }, 'Forget this'),
      ],
      action: 'Save',
      submit: form => call('/api/memories/save', { id: memory?.id, content: form.get('content'), category: form.get('category'), pinned: form.get('pinned') === 'on', scope: form.get('scope') ?? undefined }),
    })
    if (done || await next?.()) await again()
  }
  /** A promise, or how two people belong together. She writes these herself, so here they can only go. @param {{ id: string, words: string, address: string }} item */
  const letGo = async ({ id, words, address }) => {
    const done = await ask({ title: 'Forget this?', about: h('p', {}, h('q', { dir: 'auto' }, words), ' ', 'You can bring it back for 30 days.'), fields: [h('p.note', { dir: 'auto' }, address)], action: 'Forget', danger: true, submit: () => call('/api/memory/let-go', { id }) })
    if (done) await again()
  }
  const add = () => chooseFrom({
    title: 'Add memory',
    options: [
      ['edit', 'Write it down', () => open(), { sub: 'A fact or preference' }],
      ['save', 'Import memories', () => importMemories(again), { sub: 'From another assistant, or from a document' }],
    ],
  })
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(read, 200) })
  const learned = learnedGroup()
  const gone = goneRow('memory', again, about)
  const othersGone = goneRow('other', again)
  const files = memoryFiles(async () => { await again(); await learned.refresh() })
  void read()
  const wanted = new URLSearchParams(location.search)
  if (wanted.has('new') || wanted.has('import')) {
    history.replaceState(history.state, '', '/memory')
    void (wanted.has('new') ? open() : importMemories(again))
  }
  return {
    el: h('div.stack', {}, learned.el, h('section.group', {}, h('div.label', {}, h('h2', {}, 'Saved memories'), h('button.small', { type: 'button', onclick: add }, 'New memory')), field, list,
      h('p.note', {}, 'Relevant memories help inform replies. Select a memory to edit or delete it.')), gone.el, othersGone.el, files.el),
    close() { closed = true; clearTimeout(timer); learned.close() },
  }
}
