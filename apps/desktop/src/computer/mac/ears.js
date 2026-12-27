// Hears the owner's own mouse and keyboard on a Mac, in every app, and says so on its output. osascript runs it, as
// JavaScript for Automation: $ and ObjC reach what macOS itself brings.
//
// macOS counts what comes from real mice and keyboards on its own. What hands.js sends never gets into that count.

ObjC.import('AppKit')
ObjC.import('CoreGraphics')
ObjC.import('unistd')

const REAL = 1
const [KEY_DOWN, ESCAPE] = [10, 53]
/** Shift and its like say that they changed, and never that they went down. */
const HELD_KEYS = 12
const PRESSES = [1, 3, 25, 22]
const MOVES = [5, 6, 7, 27]
const LOOK_US = 12000
const BEAT_LOOKS = 80

const count = kinds => kinds.reduce((sum, kind) => sum + Number($.CGEventSourceCounterForEventType(REAL, kind)), 0)

// oxlint-disable-next-line no-unused-vars -- osascript calls it.
function run() {
  const output = $.NSFileHandle.fileHandleWithStandardOutput
  const say = said => { output.writeData($(`${JSON.stringify(said)}\n`).dataUsingEncoding($.NSUTF8StringEncoding)) }
  const isDown = () => Boolean($.CGEventSourceKeyState(REAL, ESCAPE))
  const owner = $.getppid()
  let [keys, held, presses, moves, wasDown, at] = [count([KEY_DOWN]), count([HELD_KEYS]), count(PRESSES), count(MOVES), isDown(), $.NSEvent.mouseLocation]
  say({ isReady: true })
  // When the app is gone, nobody needs ears.
  for (let looks = 1; $.getppid() === owner; looks += 1) {
    $.usleep(LOOK_US)
    const [newKeys, newHeld, newPresses, newMoves, isNow] = [count([KEY_DOWN]), count([HELD_KEYS]), count(PRESSES), count(MOVES), isDown()]
    // Escape that stays down is one press of it. A very quick one is up again by now, and then the count tells of a key.
    if (isNow && !wasDown) say({ hand: { kind: 'key', isEscape: true } })
    else if ((newKeys !== keys && !isNow) || newHeld !== held) say({ hand: { kind: 'key', isEscape: false } })
    if (newPresses !== presses) say({ hand: { kind: 'press' } })
    if (newMoves !== moves) {
      const to = $.NSEvent.mouseLocation
      // At the edge of the screen the arrow stands still, and the hand doesn't.
      say({ hand: { kind: 'move', by: Math.max(1, Math.round(Math.hypot(to.x - at.x, to.y - at.y))) } })
      at = to
    }
    ;[keys, held, presses, moves, wasDown] = [newKeys, newHeld, newPresses, newMoves, isNow]
    if (looks % BEAT_LOOKS === 0) say({ beat: true })
  }
}
