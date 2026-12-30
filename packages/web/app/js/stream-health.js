/** Phones can resume a frozen, apparently OPEN socket long after its last server event.
 * Reconnect the read side only. Never POST the user's message again.
 * @param {EventSource} source @param {() => void} recover */
export function watchStream(source, recover) {
  let last = Date.now()
  let stopped = false
  const pulse = () => { last = Date.now() }
  const check = () => {
    if (stopped || document.hidden || Date.now() - last < 55_000) return
    stop()
    recover()
  }
  const timer = setInterval(check, 10_000)
  source.addEventListener('open', pulse)
  source.addEventListener('ping', pulse)
  document.addEventListener('visibilitychange', check)
  function stop() {
    stopped = true
    clearInterval(timer)
    document.removeEventListener('visibilitychange', check)
    source.removeEventListener('open', pulse)
    source.removeEventListener('ping', pulse)
  }
  return stop
}
