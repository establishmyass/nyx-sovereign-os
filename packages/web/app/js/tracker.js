/** One tracker: what it adds up to, a chart when it has days and numbers, and its rows. */

import { call } from './api.js'
import { ask, h, icon, iconButton, parseUrl, toast } from './dom.js'
import { locale } from './i18n.js'

/** @typedef {{ name: string, type: string, unit?: string, options?: string[], total?: string, goal?: number }} Column */
/** @typedef {{ row: number, values: Record<string, any> }} Row */

const problem = (/** @type {unknown} */ error) => toast(error instanceof Error ? error.message : String(error))
const today = () => { const now = new Date(); return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10) }
const showDay = (/** @type {string} */ day) => new Date(`${day}T12:00:00`).toLocaleDateString(locale(), { month: 'short', day: 'numeric', ...(day.slice(0, 4) === today().slice(0, 4) ? {} : { year: 'numeric' }) })

/** @param {number} value @param {Column} column */
function showNumber(value, { unit }) {
  const shown = value.toLocaleString(locale(), { maximumFractionDigits: 2 })
  return unit === undefined ? shown : /^[$€£¥]$/.test(unit) ? `${unit}${shown}` : `${shown} ${unit}`
}

/** @param {Row[]} rows @param {Column} column */
function totalOf(rows, column, /** @type {Column | undefined} */ day) {
  // The newest one is the one with the newest day, in whatever order they were written down.
  const inOrder = column.total !== 'last' || day === undefined ? rows : [...rows].sort((a, b) => String(a.values[day.name] ?? '').localeCompare(String(b.values[day.name] ?? '')) || a.row - b.row)
  const values = inOrder.map(({ values: cells }) => cells[column.name]).filter(value => typeof value === 'number')
  if (values.length === 0) return 0
  if (column.total === 'last') return values[values.length - 1] ?? 0
  const sum = values.reduce((all, value) => all + value, 0)
  return column.total === 'average' ? sum / values.length : Math.round(sum * 1e6) / 1e6
}

/** @param {Column[]} columns @param {Row[]} rows */
function summary(columns, rows) {
  if (rows.length === 0) return ''
  const checks = columns.filter(column => column.type === 'check').slice(0, 2)
  const sums = columns.filter(column => column.type === 'number' && (column.total !== undefined || column.goal !== undefined))
  const bar = (/** @type {number} */ part, /** @type {string} */ label) => h('progress', { max: 1, value: Math.max(0, Math.min(1, part)), 'aria-label': label })
  const figures = [
    ...sums.map((column) => {
      const total = totalOf(rows, column, columns.find(other => other.type === 'date'))
      return h('div', {}, h('small', {}, `${column.name}${column.total === 'average' ? ', average' : column.total === 'last' ? ', now' : ''}`), h('b', {}, showNumber(total, column)), column.goal === undefined ? '' : [h('small', {}, `of ${showNumber(column.goal, column)}`), bar(total / column.goal, column.name)])
    }),
    ...checks.map((column) => {
      const done = rows.filter(({ values }) => values[column.name] === true).length
      return h('div', {}, h('small', {}, column.name), h('b', {}, `${done} of ${rows.length}`), bar(done / rows.length, column.name))
    }),
  ]
  return figures.length === 0 ? '' : h('div.figures', {}, figures)
}

const svg = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ props, /** @type {any[]} */ children = []) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', name)
  for (const [key, value] of Object.entries(props)) el.setAttribute(key, String(value))
  el.append(...children)
  return el
}

/** The first number over the first day, added up for each day when it is a sum. @param {Column[]} columns @param {Row[]} rows */
function chart(columns, rows) {
  const day = columns.find(column => column.type === 'date')
  const value = columns.find(column => column.type === 'number')
  if (day === undefined || value === undefined) return ''
  /** @type {Map<string, number>} */
  const days = new Map()
  for (const { values } of rows) {
    const [at, amount] = [values[day.name], values[value.name]]
    if (typeof at === 'string' && typeof amount === 'number') days.set(at, value.total === 'sum' ? (days.get(at) ?? 0) + amount : amount)
  }
  const points = [...days].sort(([a], [b]) => a < b ? -1 : 1).slice(-60)
  if (points.length < 3) return ''
  const amounts = points.map(([, amount]) => amount)
  const isSum = value.total === 'sum'
  const low = isSum ? Math.min(0, ...amounts) : Math.min(...amounts)
  const high = Math.max(...amounts)
  const span = high - low || 1
  const first = Date.parse(points[0]?.[0] ?? '')
  const lastDay = points[points.length - 1]?.[0] ?? ''
  const length = Date.parse(lastDay) - first || 1
  const [width, height] = [600, 130]
  const place = (/** @type {[string, number]} */ [at, amount]) => ({ x: 8 + (Date.parse(at) - first) / length * (width - 16), y: 8 + (high - amount) / span * (height - 16) })
  const thick = Math.max(3, Math.min(26, (width - 16) / (length / 86_400_000 + 1) * 0.7))
  const zero = place([points[0]?.[0] ?? '', Math.max(low, 0)]).y
  const marks = points.map((point) => {
    const { x, y } = place(point)
    const label = svg('title', {}, [`${showDay(point[0])}: ${showNumber(point[1], value)}`])
    return isSum ? svg('rect', { x: Math.max(0, Math.min(width - thick, x - thick / 2)), y: Math.min(y, zero), width: thick, height: Math.max(1, Math.abs(zero - y)), rx: 2 }, [label]) : svg('circle', { cx: x, cy: y, r: 4 }, [label])
  })
  const line = isSum ? [] : [svg('polyline', { points: points.map(point => { const { x, y } = place(point); return `${x},${y}` }).join(' ') })]
  return h('figure.chart', {}, h('figcaption', {}, h('span', {}, value.name), h('span', {}, `${showNumber(low, value)} to ${showNumber(high, value)}`)),
    svg('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `${value.name} from ${showDay(points[0]?.[0] ?? '')} to ${showDay(lastDay)}` }, [...line, ...marks]),
    h('div.ends', {}, h('span', {}, showDay(points[0]?.[0] ?? '')), h('span', {}, showDay(lastDay))))
}

/** The fields for one row. @param {Column[]} columns @param {Record<string, any>} values @param {boolean} isNew */
function rowFields(columns, values, isNew) {
  let days = 0
  return columns.map((column, i) => {
    const id = `cell-${i}`
    const value = values[column.name]
    if (column.type === 'check') return h('label.tick', {}, h('input', { type: 'checkbox', name: id, checked: value === true }), column.name)
    const start = value ?? (column.type === 'date' && isNew && days === 0 ? today() : '')
    if (column.type === 'date') days += 1
    const input = column.type === 'number' ? h('input', { id, name: id, type: 'text', inputmode: 'decimal', value: start })
      : column.type === 'date' ? h('input', { id, name: id, type: 'date', value: start })
        : column.type === 'choice' ? h('input', { id, name: id, type: 'text', list: `${id}-list`, value: start })
          : column.type === 'link' ? h('input', { id, name: id, type: 'text', inputmode: 'url', value: start })
            : h('textarea', { id, name: id, rows: String(start).length > 60 ? 4 : 1, value: start })
    return h('div', {}, h('label', { for: id }, column.unit === undefined ? column.name : `${column.name} (${column.unit})`), input, column.type === 'choice' ? h('datalist', { id: `${id}-list` }, (column.options ?? []).map(option => h('option', { value: option }))) : '')
  })
}
/** @param {Column[]} columns @param {FormData} form */
const readFields = (columns, form) => Object.fromEntries(columns.map((column, i) => [column.name, column.type === 'check' ? form.get(`cell-${i}`) !== null : String(form.get(`cell-${i}`) ?? '')]))

/** @param {string} id @param {() => unknown} refresh */
export function trackerView(id, refresh) {
  let showAll = false
  /** @type {any} */
  let item
  /** @type {Row[]} */
  let rows = []
  const el = h('div.scroll')

  /** @param {object} change */
  const change = async (change) => { const next = await call('/api/library/tracker', { id, ...change }); view.show(next.item, next.rows) }
  const add = () => ask({ title: 'A new row', fields: rowFields(item.columns, {}, true), action: 'Add', submit: form => change({ add: [readFields(item.columns, form)] }) })
  /** @param {Row} row */
  const edit = async (row) => {
    let isGone = false
    const done = await ask({
      title: 'This row',
      fields: [...rowFields(item.columns, row.values, false), h('button.plain.danger', { type: 'button', onclick: (/** @type {any} */ event) => { isGone = true; event.target.closest('dialog').close() } }, 'Delete this row')],
      action: 'Save', submit: form => change({ change: [{ row: row.row, values: readFields(item.columns, form) }] }),
    })
    if (!done && isGone) await change({ remove: [row.row] }).catch(problem)
  }
  /** @param {Row} row @param {Column} column */
  const cell = (row, column) => {
    const value = row.values[column.name]
    switch (column.type) {
      case 'check': return h('td.tick', {}, h('label', { onclick: (/** @type {Event} */ event) => event.stopPropagation() }, h('input', { type: 'checkbox', checked: value === true, 'aria-label': `${column.name}, ${row.values[item.columns.find((/** @type {Column} */ other) => other.type === 'text')?.name] ?? ''}`, onchange: (/** @type {any} */ event) => change({ change: [{ row: row.row, values: { [column.name]: event.target.checked } }] }).catch((error) => { problem(error); void refresh() }) })))
      case 'number': return h('td.n', {}, value === undefined ? '' : showNumber(value, column))
      case 'date': return h('td.day', {}, value === undefined ? '' : showDay(value))
      case 'choice': return h('td', {}, value === undefined ? '' : h('span.pill', {}, value))
      case 'link': return h('td', {}, value === undefined ? '' : h('a', { href: value, target: '_blank', rel: 'noopener noreferrer', onclick: (/** @type {Event} */ event) => event.stopPropagation() }, parseUrl(value)?.hostname.replace(/^www\./, '') ?? value))
      default: return h('td.words', {}, value ?? '')
    }
  }
  const view = {
    el,
    /** @param {any} nextItem @param {Row[]} nextRows */
    show(nextItem, nextRows) {
      item = nextItem
      rows = nextRows
      /** @type {Column[]} */
      const columns = item.columns
      const day = columns.find(column => column.type === 'date')
      // Without numbers, a tick means that a row is done. With them it is one more fact, like "outside".
      const check = columns.some(column => column.type === 'number') ? undefined : columns.find(column => column.type === 'check')
      // The newest day first. A list to tick shows first what is still open.
      const sorted = [...rows].sort((a, b) => check !== undefined && (a.values[check.name] === true) !== (b.values[check.name] === true) ? a.values[check.name] === true ? 1 : -1
        : day === undefined ? a.row - b.row : (check === undefined ? -1 : 1) * String(a.values[day.name] ?? '').localeCompare(String(b.values[day.name] ?? '')) || b.row - a.row)
      const shown = showAll ? sorted : sorted.slice(0, 100)
      const top = el.scrollTop
      el.replaceChildren(h('div.page.tracker', {}, summary(columns, rows), chart(columns, rows),
        rows.length === 0 ? h('p.none', {}, 'Nothing in it yet. Add the first row, or tell Nyx in the chat.')
          : h('div.card.table', { tabindex: 0 }, h('table', {}, h('thead', {}, h('tr', {}, columns.map(column => h(`th${column.type === 'number' ? '.n' : ''}`, {}, column.name)), h('th.change', {}, h('span.visually-hidden', {}, 'Change')))),
            h('tbody', {}, shown.map(row => h(`tr${check !== undefined && row.values[check.name] === true ? '.done' : ''}`, { onclick: () => edit(row) }, columns.map(column => cell(row, column)), h('td.change', {}, iconButton('edit', 'Change this row', () => undefined))))))),
        rows.length > shown.length ? h('button.plain', { type: 'button', onclick: () => { showAll = true; view.show(item, rows) } }, `Show all ${rows.length} rows`) : ''),
      h('button.primary.add', { type: 'button', onclick: add }, icon('plus'), 'Add'))
      el.scrollTop = top
    },
  }
  return view
}

const TYPES = /** @type {[string, string][]} */ ([['text', 'Words'], ['number', 'Number'], ['date', 'Day'], ['check', 'Tick'], ['choice', 'Choice'], ['link', 'Link']])

/** Make a tracker, or change its name and columns. @param {{ id?: string, title: string, columns: Column[] }} item @returns {Promise<{ item?: any }>} */
export async function editColumns(item) {
  /** @type {any} */
  let result = {}
  /** @type {any} */
  let wanted
  const rows = h('div.columns')
  /** @param {Partial<Column> & { was?: string }} column */
  const line = (column) => {
    const extra = h('div.three')
    const type = h('select', { 'aria-label': 'Kind', onchange: () => details() }, TYPES.map(([id, name]) => h('option', { value: id, selected: id === (column.type ?? 'text') }, name)))
    const details = () => extra.replaceChildren(...(type.value === 'number' ? [
      h('input', { type: 'text', 'aria-label': 'Unit', placeholder: 'Unit, like $', maxlength: 12, value: column.unit ?? '', data: { part: 'unit' } }),
      h('select', { 'aria-label': 'What it adds up to', data: { part: 'total' } }, [['', 'No total'], ['sum', 'Sum'], ['average', 'Average'], ['last', 'Newest']].map(([id, name]) => h('option', { value: id, selected: id === (column.total ?? '') }, name))),
      h('input', { type: 'text', inputmode: 'decimal', 'aria-label': 'Goal', placeholder: 'Goal', value: column.goal ?? '', data: { part: 'goal' } }),
    ] : type.value === 'choice' ? [h('input', { type: 'text', 'aria-label': 'Choices', placeholder: 'Choices, with commas', value: (column.options ?? []).join(', '), data: { part: 'options' } })] : []))
    details()
    const el = h('div.column', { data: { was: column.name ?? '' } }, h('div.pair', {}, h('input', { type: 'text', 'aria-label': 'Column', placeholder: 'Column', maxlength: 60, value: column.name ?? '', data: { part: 'name' } }), type, iconButton('close', 'Remove this column', () => el.remove())), extra)
    return el
  }
  rows.append(...item.columns.map(line))
  const read = () => [...rows.children].map((/** @type {any} */ el) => {
    const part = (/** @type {string} */ name) => el.querySelector(`[data-part=${name}]`)?.value.trim() ?? ''
    return { name: part('name'), was: el.dataset.was, type: el.querySelector('select').value, unit: part('unit'), total: part('total'), goal: part('goal'), options: part('options').split(',').map((/** @type {string} */ option) => option.trim()).filter(Boolean) }
  }).filter(column => column.name !== '')
  await ask({
    title: item.id === undefined ? 'New tracker' : 'Name and columns',
    fields: [
      h('div', {}, h('label', { for: 'tracker-title' }, 'Name'), h('input', { id: 'tracker-title', name: 'title', type: 'text', maxlength: 160, required: true, value: item.title })),
      h('div.columns-field', {}, h('label', {}, 'Columns'), rows, h('button.small', { type: 'button', onclick: () => { const next = line({}); rows.append(next); next.querySelector('input').focus() } }, 'Add a column')),
          ],
    action: item.id === undefined ? 'Create' : 'Save',
    submit: async (form) => {
      wanted = { id: item.id, title: form.get('title'), columns: read() }
      result = await call('/api/library/tracker', wanted)
    },
  })
  if (result.losesCells > 0) {
    const cells = `${result.losesCells} ${result.losesCells === 1 ? 'cell' : 'cells'}`
    result = {}
    await ask({
      title: `Take away ${cells}?`, about: `What stands in ${cells} doesn't fit the new columns. It goes away and can't be brought back.`, action: 'Take away', danger: true,
      submit: async () => { result = await call('/api/library/tracker', { ...wanted, loseCells: true }) },
    })
  }
  return result
}
