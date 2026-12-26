/** Choosing a face: an animal, the color of its moon, and more for whoever wants it. Used for her and for the helpers. */

import { h, icon, toast } from './dom.js'
import { face } from './face.js'
import { AV_ACCS, AV_EXPRS, AV_PALETTES, AV_SHAPES } from './face-drawing.js'

/** @type {Record<string, string>} */
export const ANIMALS = { hexagon: 'Hex Vernier', circle: 'Gyroscope', crystal: 'Prism Pendulum', shield: 'Phase Shield', arch: 'Parabolic Arc', capsule: 'Resonator', squircle: 'Dial Plate', droplet: 'Gravity Drop', pebble: 'Eccentric Cam', cloud: 'Field Loop', starblob: 'Astrolabe', neko: 'Dipole Oscillator' }
/** @type {Record<string, string>} */
export const MOONS = { titanium: 'Titanium', arctic: 'Prussian Blue', ink: 'Deep Ink', crimson: 'Crimson', mint: 'Mint Lacquer', jade: 'Jade', porcelain: 'Porcelain', starlight: 'Silver Cyan', 'obsidian-gold': 'Obsidian Gold', sakura: 'Dark Sakura', amber: 'Copper Amber', mocha: 'Walnut' }
/** @type {Record<string, string>} */
const EYES = { focused: 'Locked', cool: 'Static', attentive: 'Calibrated', curious: 'Probe', happy: 'Resonant', proud: 'Full Load', excited: 'Transit', wink: 'Yaw', mischievous: 'Perturb', surprised: 'Pulse', shy: 'Damped', sleepy: 'Idle' }
/** @type {Record<string, string>} */
const EXTRAS = { none: 'Pure', visor: 'Vernier', antenna: 'Polar Axis', crescent: 'Eccentric Arc', halo: 'Precession Ring', headphones: 'Dipole Anchor', crown: 'Tri-Node', sprout: 'Vector Arrow' }

/** A face to begin with that no other helper has yet. @param {any[]} [taken] */
export function freshLook(taken = []) {
  const free = (/** @type {string[]} */ ids, /** @type {string} */ key) => {
    const left = ids.filter(id => !taken.some(look => look?.[key] === id))
    return (left.length > 0 ? left : ids)[Math.floor(Math.random() * (left.length || ids.length))]
  }
  return { shape: free(Object.keys(ANIMALS).slice(1), 'shape'), color: free(Object.keys(MOONS).slice(1), 'color'), expression: 'curious', accessory: 'none', customImage: '' }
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
  const named = (/** @type {readonly any[]} */ list, /** @type {Record<string, string>} */ names) => /** @type {[string, string][]} */ (list.map(item => [item.id, names[item.id] ?? item.id]))
  const moon = (/** @type {string} */ id) => {
    const dot = h('span.moon')
    const pal = /** @type {any} */ (AV_PALETTES)[id]; dot.style.setProperty('--moon', pal?.moon ?? pal?.accent ?? '#22d3ee')
    return dot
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
  const animals = choices('Geometry', 'shape', named(AV_SHAPES, ANIMALS), id => face(56, { ...draft, customImage: '', accessory: 'none', shape: id }), 'faces')
  const moons = choices('Color', 'color', Object.keys(AV_PALETTES).map(id => [id, MOONS[id] ?? id]), moon, 'moons')
  const more = h('details.fold.card', {}, h('summary.row', {}, h('span.main', {}, h('b', {}, 'Motion, accents and pictures')), icon('arrow')),
    h('div.fold-body', {}, h('h3', {}, 'Motion'), choices('Motion', 'expression', named(AV_EXPRS, EYES), id => face(50, { ...draft, customImage: '', expression: id }), 'faces'),
      h('h3', {}, 'Accent'), choices('Accent', 'accessory', named(AV_ACCS, EXTRAS), id => face(50, { ...draft, customImage: '', accessory: id }), 'faces'),
      h('button', { type: 'button', onclick: () => picker.click() }, 'Use a picture instead'), picker))
  draw()
  return { preview, animals, moons, more, draw }
}
