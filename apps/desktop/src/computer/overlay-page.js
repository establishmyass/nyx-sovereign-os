/** The frame around the screen, as the app says it. */

const [spot, what, how] = ['spot', 'what', 'how'].map(id => document.getElementById(id))
/** A step is over quickly. Its words stay long enough to be read. */
const TO_READ_MS = 1400
let clear
let last = 0

const time = until => new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

nyxOverlay.hear(({ apps, until, isWithOwner, doing, at, isHidden }) => {
  document.body.hidden = isHidden
  document.body.classList.toggle('yours', isWithOwner)
  if (isWithOwner) {
    clearTimeout(clear)
    spot.hidden = true
    what.textContent = 'Mouse and keyboard are yours'
    how.textContent = 'Give them back in Nyx when you are done, or press Escape twice to stop her.'
    return
  }
  how.textContent = 'Move the mouse to take over. Press Escape twice to stop her.'
  const rest = () => { spot.hidden = true; what.textContent = `Nyx is using ${apps.join(', ')} until ${time(until)}` }
  clearTimeout(clear)
  if (doing === '') { clear = setTimeout(rest, Math.max(0, last + TO_READ_MS - Date.now())); return }
  last = Date.now()
  what.textContent = doing
  spot.hidden = at === undefined
  if (at === undefined) return
  Object.assign(spot.style, { left: `${at.x + at.width / 2}px`, top: `${at.y + at.height / 2}px`, width: `${at.width + 10}px`, height: `${at.height + 10}px` })
  // The same spot twice in a row shows twice.
  spot.replaceWith(spot)
})
