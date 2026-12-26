/** Choosing a face: its outline, its color, and something to wear for whoever wants it. Used for her and for the helpers. */

import { h, icon, toast } from './dom.js'
import { face, portrait } from './face.js'
import { COLORS, EXTRAS, SHAPES } from './face-drawing.js'

/** A face to begin with that no other helper has yet. @param {any[]} [taken] */
export function freshLook(taken = []) {
  const free = (/** @type {string[]} */ ids, /** @type {string} */ key) => {
    const left = ids.filter(id => !taken.some(look => look?.[key] === id))
    return (left.length > 0 ? left : ids)[Math.floor(Math.random() * (left.length || ids.length))]
  }
  return { shape: free(Object.keys(SHAPES).slice(1), 'shape'), color: free(Object.keys(COLORS).slice(1), 'color'), accessory: 'none', customImage: '' }
}

/**
 * The picker, with a large face on top. It changes `draft` and calls `changed` each time.
 * @param {any} draft @param {() => void} [changed]
 */
export function lookPicker(draft, changed) {
  const preview = h('div.preview', { 'aria-hidden': 'true' })
  /** @type {(() => void)[]} */
  const refills = []
  const draw = () => { preview.replaceChildren(face(168, draft)); for (const refill of refills) refill() }
  /** @param {string} label @param {string} key @param {[string, string][]} options @param {(id: string) => any} drawOne @param {string} classes */
  const choices = (label, key, options, drawOne, classes) => {
    const el = h(`div.${classes}`, { role: 'radiogroup', 'aria-label': label })
    const buttons = options.map(([id, name]) => h('button', { type: 'button', role: 'radio', 'aria-label': name, title: name, onclick: () => { draft[key] = id; draft.customImage = ''; draw(); changed?.() } }))
    el.append(...buttons)
    el.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => {
      const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
      if (step === 0) return
      event.preventDefault()
      const next = buttons[(buttons.indexOf(/** @type {any} */ (document.activeElement)) + step + buttons.length) % buttons.length]
      next?.click()
      next?.focus()
    })
    refills.push(() => {
      buttons.forEach((button, i) => {
        const id = /** @type {[string, string]} */ (options[i])[0]
        const isOn = draft[key] === id && !draft.customImage
        button.setAttribute('aria-checked', String(isOn))
        button.tabIndex = isOn || i === 0 && !options.some(([other]) => other === draft[key]) ? 0 : -1
        button.replaceChildren(drawOne(id))
      })
    })
    return el
  }
  const named = (/** @type {Record<string, { name: string }>} */ all) => Object.entries(all).map(([id, { name }]) => /** @type {[string, string]} */ ([id, name]))
  const dot = (/** @type {string} */ id) => {
    const el = h('span.moon')
    el.style.setProperty('--moon', COLORS[id]?.moon ?? '')
    return el
  }
  const picker = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: async () => {
    const picture = await createImageBitmap(picker.files[0]).catch(() => undefined)
    if (picture === undefined) { toast('That picture can\'t be read.'); return }
    const side = Math.min(picture.width, picture.height)
    const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 320 })
    canvas.getContext('2d')?.drawImage(picture, (picture.width - side) / 2, (picture.height - side) / 2, side, side, 0, 0, 320, 320)
    draft.customImage = canvas.toDataURL('image/jpeg', 0.85)
    draw()
    changed?.()
  } })
  const shapes = choices('Shape', 'shape', named(SHAPES), id => portrait({ ...draft, customImage: '', accessory: 'none', shape: id }), 'faces')
  const colors = choices('Color', 'color', named(COLORS), dot, 'moons')
  const more = h('details.fold.card', {}, h('summary.row', {}, h('span.main', {}, h('b', {}, 'Something to wear, or a picture')), icon('arrow')),
    h('div.fold-body', {}, choices('Something to wear', 'accessory', Object.entries(EXTRAS), id => portrait({ ...draft, customImage: '', accessory: id }), 'faces'),
      h('button', { type: 'button', onclick: () => picker.click() }, 'Use a picture instead'), picker))
  draw()
  return { preview, shapes, colors, more, draw }
}
