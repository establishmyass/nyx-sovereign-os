/** When a part of the app doesn't arrive, as with a weak connection or in the middle of an update, the page would stay empty. So it loads once more. */

addEventListener('error', (/** @type {Event} */ event) => {
  const isPart = event instanceof ErrorEvent || event.target instanceof HTMLScriptElement
  if (!isPart || document.getElementById('app')?.childElementCount) return
  const last = Number(sessionStorage.getItem('nyx.once-more'))
  if (Date.now() - last < 30_000) return
  sessionStorage.setItem('nyx.once-more', String(Date.now()))
  setTimeout(() => location.reload(), 1000)
}, true)
