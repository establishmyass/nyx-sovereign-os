/** What she remembers, for the owner to read, change and add to. */

import { OfflineError, call, load } from './api.js'
import { ask, chooseFrom, h, icon, say, toast } from './dom.js'
import { t } from './i18n.js'
import { learnedGroup } from './learned.js'
import { nothing } from './parts.js'
import { earlierButton, goneRow } from './versions.js'

/** @type {Record<string, string>} */
const KINDS = { identity: 'About you', preference: 'What you like', goal: 'Goal', relationship: 'People', project: 'Project', routine: 'Routine', episodic: 'What happened', knowledge: 'Good to know' }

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
    .filter(line => line.length > 3 && !line.endsWith(':')))].slice(0, 300)
}

/** What to ask another assistant for. */
const QUESTION = 'Write down everything that you remember about me, one fact on each line, without headings.'

/** @param {() => unknown} [done] */
export async function importMemories(done) {
  const file = h('input', { type: 'file', hidden: true, accept: '.txt,.md,.csv,.json,.pdf,.docx,.xlsx,.pptx', onchange: async (/** @type {any} */ event) => {
    const [chosen] = event.target.files
    event.target.value = ''
    if (chosen === undefined) return
    if (/\.(?:txt|md)$/i.test(chosen.name)) { text.value = await chosen.text(); return }
    try {
      if (chosen.size > 5_900_000) throw new Error('This file is too large. It can have up to 6 MB.')
      const result = await call('/api/memories/document', { filename: chosen.name, mimeType: chosen.type, dataBase64: await toBase64(chosen) })
      toast(`She read "${result.filename}".`)
      await done?.()
      text.closest('dialog').close()
    } catch (error) { say(error) }
  } })
  const text = h('textarea', { name: 'text', rows: 8, placeholder: 'One thing on each line', 'aria-label': 'What she should remember' })
  /** @type {string[]} */
  let lines = []
  const read = await ask({
    title: 'Import memories',
    about: h('p', {}, 'Ask your other assistant: ', h('q', {}, QUESTION), ' Then paste the answer here.'),
    fields: [text, h('button.plain', { type: 'button', onclick: () => file.click() }, icon('file'), 'Open a file or a document'), file],
    action: 'Continue',
    submit: () => { lines = splitMemories(text.value); if (lines.length === 0) throw new Error('Paste something first.') },
  })
  if (!read) return
  const saved = await ask({
    title: lines.length === 1 ? 'Remember this?' : `Remember these ${lines.length} things?`,
    fields: [h('div.card.checks', {}, lines.map((line, i) => h('label.row', {}, h('input', { type: 'checkbox', name: `line-${i}`, checked: true }), h('span.main', { dir: 'auto' }, line))))],
    action: 'Remember',
    submit: async (form) => {
      const { count } = await call('/api/memories/import', { lines: lines.filter((_line, i) => form.get(`line-${i}`) !== null) })
      toast(count === 1 ? 'She will remember it.' : `She will remember ${count} things.`)
    },
  })
  if (saved) await done?.()
}

export function memorySide() {
  let closed = false
  let count = 0
  let shown = 12
  /** @type {any[]} */
  let memories = []
  const list = h('div.card')
  const search = h('input', { type: 'search', placeholder: 'Search her memory', 'aria-label': 'Search her memory' })
  const field = h('label.search', { hidden: true }, icon('search'), search)

  const draw = () => {
    if (search.value === '') field.hidden = memories.length <= 8
    list.replaceChildren(...memories.slice(0, shown).map(memory => h('button.row', { type: 'button', onclick: () => { void open(memory) } },
      h('span.main', {}, h('b', { dir: 'auto' }, memory.content), h('small', {}, about(memory))), icon('arrow'))))
    if (memories.length === 0) list.append(nothing(search.value === '' ? 'She doesn\'t know anything about you yet.' : 'Nothing found.'))
    if (memories.length > shown) list.append(h('button.row.more', { type: 'button', onclick: () => { shown += 40; draw() } }, 'Show more'))
  }
  const read = async () => {
    const mine = count += 1
    try {
      await load(`/api/memories?q=${encodeURIComponent(search.value.trim())}`, (next) => {
        if (closed || mine !== count) return
        memories = next.memories
        draw()
      })
    } catch (error) {
      if (error instanceof OfflineError) { if (memories.length === 0) list.replaceChildren(nothing('Her memory needs a connection the first time.')) }
      else say(error)
    }
  }
  /** @param {any} [memory] */
  const open = async (memory) => {
    /** @type {(() => Promise<boolean>) | undefined} */
    let next
    const done = await ask({
      title: memory === undefined ? 'Teach her something' : 'Change this memory',
      fields: [
        h('textarea', { name: 'content', rows: 4, maxlength: 2000, required: true, 'aria-label': 'What she should remember', value: memory?.content ?? '' }),
        h('select', { name: 'category', 'aria-label': 'Kind' }, Object.entries(KINDS).map(([id, label]) => h('option', { value: id, selected: id === (memory?.category ?? 'preference') }, label))),
        h('label.check', {}, h('input', { type: 'checkbox', name: 'pinned', checked: memory?.pinned === true }), h('span', {}, 'Always keep it in mind')),
        memory === undefined ? '' : earlierButton('memory', memory.id, read, about),
        memory === undefined ? '' : h('button.plain.danger', { type: 'button', onclick: (/** @type {any} */ event) => {
          next = () => ask({ title: 'Forget this?', about: h('p', {}, h('q', { dir: 'auto' }, memory.content), ' ', 'You can bring it back for 30 days.'), action: 'Forget', danger: true, submit: () => call('/api/memories/forget', { id: memory.id }) })
          event.target.closest('dialog').close()
        } }, 'Forget this'),
      ],
      action: 'Save',
      submit: form => call('/api/memories/save', { id: memory?.id, content: form.get('content'), category: form.get('category'), pinned: form.get('pinned') === 'on' }),
    })
    if (done || await next?.()) { await read(); await gone.refresh() }
  }
  const add = () => chooseFrom({
    title: 'Teach her something',
    options: [
      ['edit', 'Write it down', () => open(), { sub: 'One thing that she should know' }],
      ['save', 'Import memories', () => importMemories(read), { sub: 'From another assistant, or from a document' }],
    ],
  })
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(read, 200) })
  const learned = learnedGroup()
  const gone = goneRow('memory', read, about)
  void read()
  const wanted = new URLSearchParams(location.search)
  if (wanted.has('new') || wanted.has('import')) {
    history.replaceState(history.state, '', '/memory')
    void (wanted.has('new') ? open() : importMemories(read))
  }
  return {
    el: h('div.stack', {}, learned.el, h('section.group', {}, h('div.label', {}, h('h2', {}, 'What she remembers'), h('button.small', { type: 'button', onclick: add }, 'New memory')), field, list,
      h('p.note', {}, 'She thinks of what fits before every answer. Press one to change it, or to let her forget it.')), gone.el),
    close() { closed = true; clearTimeout(timer); learned.close() },
  }
}
