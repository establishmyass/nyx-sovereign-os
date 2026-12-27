/** A system that exists only here: a few windows with a few things in them, and an owner whose hands a test moves. */

/** @typedef {import('../../src/computer/driver.js').Thing} Thing */

const RED = [200, 40, 40]
const BLUE = [40, 40, 200]

export class StandinDriver {
  /** Every step that got through, oldest first. @type {any[]} */
  did = []
  frontApp = 'Notes'
  title = 'Shopping'
  /** @type {Thing[]} */
  things = [
    { key: 'bold', kind: 'button', name: 'Bold', area: { x: 100, y: 100, width: 40, height: 20 } },
    { key: 'title', kind: 'text field', name: 'Title', value: '', area: { x: 100, y: 200, width: 200, height: 20 } },
  ]
  windows = [{ app: 'Notes', area: { x: 50, y: 50, width: 400, height: 300 } }, { app: 'Bank', area: { x: 0, y: 0, width: 800, height: 600 } }]
  screen = { x: 0, y: 0, width: 800, height: 600 }
  /** Squares on the screen in a colour of their own. @type {{ area: import('../../src/computer/driver.js').Area, color: number[] }[]} */
  spots = [{ area: { x: 60, y: 60, width: 20, height: 20 }, color: RED }]
  lacks = ''
  letGos = 0
  closed = 0
  listeners = 0
  /** @type {import('../../src/computer/driver.js').Ears | undefined} */
  ears
  /** What a step waits for. @type {(step: any, signal: AbortSignal) => Promise<void>} */
  before = async () => undefined
  /** What a step does to the screen. @type {(step: any) => void} */
  effect = (step) => { this.title += '.'; if (step.do === 'open') this.frontApp = step.app }
  /** What happens while a picture is taken. */
  meanwhile = () => undefined

  missing = async () => this.lacks
  apps = async () => ['Notes', 'Mail', 'Bank']
  listen = async (/** @type {import('../../src/computer/driver.js').Ears} */ ears) => { this.ears = ears; this.listeners += 1; return () => { this.listeners -= 1 } }
  look = async () => ({ app: this.frontApp, title: this.title, things: this.things.map(thing => ({ ...thing })), windows: this.windows })
  front = async () => ({ app: this.frontApp, takesSecret: this.things.some(({ hasKeyboard, takesSecret }) => hasKeyboard === true && takesSecret === true) })
  shoot = async () => {
    const { width, height } = this.screen
    const pixels = Buffer.alloc(width * height * 4, 255)
    for (const { app, area } of this.windows.toReversed()) this.paint(pixels, area, app === 'Bank' ? BLUE : [250, 250, 250])
    for (const { area, color } of this.spots) this.paint(pixels, area, color)
    this.meanwhile()
    return { area: this.screen, width, height, pixels }
  }
  /** @param {Buffer} pixels @param {import('../../src/computer/driver.js').Area} area @param {number[]} color */
  paint(pixels, area, color) {
    for (let y = area.y; y < area.y + area.height; y += 1) for (let x = area.x; x < area.x + area.width; x += 1) pixels.set([...color, 255], (y * this.screen.width + x) * 4)
  }
  act = async (/** @type {any} */ step, /** @type {AbortSignal} */ signal) => {
    await this.before(step, signal)
    if (signal.aborted) return
    this.did.push(step)
    if (step.do === 'focus') for (const thing of this.things) { delete thing.hasKeyboard; if (thing.key === step.thing.key) thing.hasKeyboard = true }
    else if (step.do === 'type') for (const thing of this.things) { if (thing.hasKeyboard) thing.value = (thing.value ?? '') + step.text }
    else this.effect(step)
  }
  letGo = async () => { this.letGos += 1 }
  close = async () => { this.closed += 1 }
}
