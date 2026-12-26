/** Cuts a step into the small pieces that a helper does one at a time, so that nothing more goes out once the owner takes over. */

/** @typedef {import('../driver.js').Step} Step */
/** @typedef {import('../driver.js').Point} Point */
/** @typedef {import('../driver.js').View} View */
/**
 * How far a piece scrolls is in points, more than 0 for down.
 * @typedef {{ do: 'press', key?: string, at?: Point, button: 'left' | 'right', count: number }
 *   | { do: 'focus', key: string }
 *   | { do: 'type', text: string }
 *   | { do: 'key', key: string, held: string[] }
 *   | { do: 'scroll', at: Point, by: number }
 *   | { do: 'mouse', what: 'down' | 'move' | 'up', at: Point }} Piece
 */

const COVERED = 'Something else lies over it. Move that away first.'
const LETTERS = 8
const MOVES = 12
/** After one page, a little of the one before still shows. */
const OF_A_PAGE = 0.85

const isIn = (/** @type {import('../driver.js').Area} */ area, /** @type {Point} */ { x, y }) => x >= area.x && y >= area.y && x < area.x + area.width && y < area.y + area.height

/** The middle of the window in front, if nothing lies over it. @param {View | undefined} view @returns {Point} */
function middleOf(view) {
  const windows = (view?.windows ?? []).filter(({ isOverlay }) => isOverlay !== true)
  const front = windows.find(({ app }) => app === view?.app)
  if (front === undefined) throw new Error('There is no window in front to scroll in.')
  const point = { x: Math.floor(front.area.x + front.area.width / 2), y: Math.floor(front.area.y + front.area.height / 2) }
  if (windows.find(({ area }) => isIn(area, point)) !== front) throw new Error(COVERED)
  return point
}

/** @param {string} text @returns {Piece[]} */
function writing(text) {
  /** @type {Piece[]} */
  const pieces = []
  for (const run of text.replace(/\r\n?/g, '\n').split(/([\n\t])/)) {
    if (run === '\n' || run === '\t') pieces.push({ do: 'key', key: run === '\n' ? 'Enter' : 'Tab', held: [] })
    else for (let letters = [...run]; letters.length > 0; letters = letters.slice(LETTERS)) pieces.push({ do: 'type', text: letters.slice(0, LETTERS).join('') })
  }
  return pieces
}

/** @param {Exclude<Step, { do: 'open' }>} step @param {View | undefined} view what she saw last @returns {Piece[]} */
export function piecesOf(step, view) {
  switch (step.do) {
    case 'press': {
      const { thing, point, button, times } = step
      const isPlain = button === 'left' && times === 1
      if (point === undefined && !(isPlain && thing !== undefined)) throw new Error(COVERED)
      return Array.from({ length: times }, (_, i) => ({ do: 'press', ...(isPlain && thing !== undefined ? { key: thing.key } : {}), ...(point === undefined ? {} : { at: point }), button, count: i + 1 }))
    }
    case 'focus': return [{ do: 'focus', key: step.thing.key }]
    case 'type': return writing(step.text)
    case 'keys': return [{ do: 'key', key: step.key, held: step.held }]
    case 'scroll': {
      if (step.thing !== undefined && step.point === undefined) throw new Error(COVERED)
      const at = step.point ?? middleOf(view)
      const page = (view?.windows?.find(({ area, isOverlay }) => isOverlay !== true && isIn(area, at))?.area.height ?? 600) * OF_A_PAGE
      /** @type {Piece[]} */
      const pieces = []
      for (let left = Math.abs(step.by); left > 0; left -= 1) pieces.push({ do: 'scroll', at, by: Math.round(Math.sign(step.by) * Math.min(left, 1) * page) })
      return pieces
    }
    default: {
      const { from, to } = step
      const way = Array.from({ length: MOVES }, (_, i) => ({ x: Math.round(from.x + (to.x - from.x) * (i + 1) / MOVES), y: Math.round(from.y + (to.y - from.y) * (i + 1) / MOVES) }))
      return [{ do: 'mouse', what: 'down', at: from }, ...way.map(at => ({ do: /** @type {const} */ ('mouse'), what: /** @type {const} */ ('move'), at })), { do: 'mouse', what: 'up', at: to }]
    }
  }
}
