/** A module can fail before the main app attaches its error handlers. Recover even when a
 * browser reports a failed dependency only through an empty mount point after load. */
{
  let pending = false
  const retryKey = 'nyx.once-more'
  function recover() {
    if (pending || document.getElementById('app')?.childElementCount) return
    pending = true
    setTimeout(() => {
      const root = document.getElementById('app')
      if (!root || root.childElementCount) return
      let language = navigator.language
      try {
        language = localStorage.getItem('nyx.lang') || language
        const last = Number(sessionStorage.getItem(retryKey))
        if (!last || Date.now() - last >= 30_000) {
          sessionStorage.setItem(retryKey, String(Date.now()))
          location.reload()
          return
        }
      } catch { /* Manual reload also works without browser storage. */ }
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'retry-app'
      button.textContent = language.startsWith('zh') ? '加载失败，点击重试' : 'App failed to load. Try again'
      button.onclick = () => location.reload()
      root.append(button)
    }, 1000)
  }
  addEventListener('error', (/** @type {Event} */ event) => {
    if (event instanceof ErrorEvent || event.target instanceof HTMLScriptElement) recover()
  }, true)
  addEventListener('load', () => {
    if (!document.getElementById('app')?.childElementCount) { recover(); return }
    try { sessionStorage.removeItem(retryKey) } catch { /* optional */ }
  }, { once: true })
}
