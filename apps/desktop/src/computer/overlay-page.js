/** The frame around the screen. The app says what it shows. */

const [spotNow, what, how] = ['spot', 'what', 'how'].map(id => document.getElementById(id))

nyxOverlay.hear(({ isHidden, isWithOwner, isCut, spot, ...words }) => {
  document.body.hidden = isHidden
  document.body.classList.toggle('yours', isWithOwner)
  document.body.classList.toggle('cut', isCut)
  what.textContent = words.what
  how.textContent = words.how
  spotNow.hidden = spot === undefined
  if (spot !== undefined) for (const [name, side] of Object.entries({ left: 'x', top: 'y', width: 'width', height: 'height' })) spotNow.style[name] = `${spot[side]}px`
})
