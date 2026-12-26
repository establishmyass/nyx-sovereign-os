/** Where her memory stands: a folder of files, what changed in it, and who may read it to find things by their meaning. */

import { call } from './api.js'
import { ask, h, leaveDialog, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import { group, row, selectRow } from './parts.js'
import { BY, GONE_BY, twice } from './versions.js'

/** @typedef {{ id: string, before: string, after: string }} Item */
/** @typedef {{ commit: string, at: number, by: string, count: number, items: Item[] }} Step */

/** @type {Record<string, string>} */
const NEW_BY = { owner: 'You wrote it down', nyx: 'She wrote it down', tidying: 'She tidied up', found: 'Written into the folder by hand' }
/** @type {Record<string, string>} */
const CHANGED_BY = { ...BY, found: 'Changed in the folder by hand' }

/** What happened in one step, in a word. @param {Step} step */
const wordFor = ({ by, items }) => (items.every(({ before }) => before === '') ? NEW_BY : items.every(({ after }) => after === '') ? GONE_BY : CHANGED_BY)[by] ?? ''

/** @param {Item} item */
const change = ({ before, after }) => h('div', {},
  after === '' ? '' : h('p.as-written', { dir: 'auto' }, after),
  before === '' ? '' : after === '' ? h('p.as-written', { dir: 'auto' }, h('s', {}, before)) : h('small', { dir: 'auto' }, `${t('Before that')}: ${before}`))

/** The history of the whole folder. @param {() => unknown} done */
async function showHistory(done) {
  const list = h('div.card.versions')
  let isBack = false
  /** @param {Step} step @param {boolean} isAll */
  const goBack = (step, isAll) => async (/** @type {any} */ event) => {
    try {
      const { count } = await call('/api/memory/back', { commit: step.commit, all: isAll })
      toast(count === 0 ? 'It is like that already.' : 'It is like that again.')
      isBack = true
      leaveDialog(event)
    } catch (error) { say(error) }
  }
  const more = async (/** @type {number} */ skip) => {
    const { steps, hasMore } = await call(`/api/memory/steps?skip=${skip}`)
    list.append(...steps.map((/** @type {Step} */ step) => h('div.row.wrap', {},
      h('span.main', {}, h('small', {}, [t(wordFor(step)), when(step.at)].filter(Boolean).join(' · ')), step.items.map(change), step.count > step.items.length ? h('small', {}, `And ${step.count - step.items.length} more`) : ''),
      h('div.buttons', {}, h('button.small', { type: 'button', onclick: goBack(step, false) }, 'Take this back'), twice('Make all like it was then', 'Really change all of it?', goBack(step, true))))))
    if (skip + steps.length === 0) list.append(h('p.none', {}, 'Nothing changed yet.'))
    if (hasMore) list.append(h('button.row.more', { type: 'button', onclick: (/** @type {any} */ event) => { event.target.remove(); more(skip + steps.length).catch(say) } }, 'Show more'))
  }
  try { await more(0) } catch (error) { say(error); return }
  await ask({ title: 'What changed in her memory', about: 'Each step can be taken back, and that is a step too. So nothing gets lost here.', cancel: null, action: 'Close', submit: () => undefined, fields: [list] })
  if (isBack) await done()
}

/** @param {() => Promise<void>} refresh */
export function memoryFiles(refresh) {
  const el = h('div.stack')
  /** @param {any} meaning @param {string} service */
  const choose = async (meaning, service) => {
    if (service !== 'own') { await call('/api/memory/meaning', { service }); await refresh(); return }
    const isSaved = await ask({
      title: 'A server of your own', about: 'It has to answer like OpenAI does, as Ollama and llama.cpp do.',
      fields: [
        h('label', {}, 'Address', h('input', { type: 'url', name: 'url', required: true, placeholder: 'http://192.168.1.20:11434/v1', value: meaning.url })),
        h('label', {}, 'Model', h('input', { type: 'text', name: 'model', required: true, placeholder: 'nomic-embed-text', value: meaning.model })),
      ],
      action: 'Save', submit: form => call('/api/memory/meaning', { service, url: form.get('url'), model: form.get('model') }),
    })
    await refresh()
    if (!isSaved) throw new Error('Nothing was changed.')
  }
  return {
    el,
    /** @param {any} data */
    draw({ files, meaning }) {
      if (files === undefined) return
      el.replaceChildren(
        group('Her memory as files', [
          files.hasHistory ? row({ title: 'What changed', sub: 'Every step, and the way back', onclick: () => showHistory(refresh) }) : '',
          h('div.row.wrap', {}, h('span.main', {}, h('b', {}, 'The folder'), h('small', { dir: 'auto' }, files.folder)), h('button.small', { type: 'button', onclick: async () => {
            try { const { count } = await call('/api/memory/read-again', {}); toast(`She read ${count} files.`); await refresh() } catch (error) { say(error) }
          } }, 'Read it again')),
          ...files.problems.map((/** @type {any} */ { path, line, why }) => row({ title: h('span', { dir: 'auto' }, path ?? line ?? 'Her memory'), sub: why, lead: 'alert' })),
        ], { note: files.hasHistory
          ? 'You can read and change these files with any editor. She notices it by herself, and Git keeps what they said before, on this server alone.'
          : `You can read and change these files with any editor. She notices it by herself. There is no history of the whole folder: ${files.why}` }),
        group('', [selectRow({
          title: 'Search by meaning', sub: 'So that she also finds what says the same in other words.', value: meaning.service,
          options: [['', t('Off')], ['openai', 'OpenAI'], ['own', t('A server of your own')]],
          change: service => choose(meaning, service),
        })], { note: meaning.service === '' ? 'While it is off, she compares words, and nothing of her memory leaves this server for a search.' : meaning.service === 'openai' ? 'OpenAI gets the text of every memory and of every search.' : 'Your server gets the text of every memory and of every search.' }),
      )
    },
  }
}
