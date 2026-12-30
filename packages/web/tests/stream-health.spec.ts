import { afterEach, expect, it, vi } from 'vitest'
import { watchStream } from '../app/js/stream-health.js'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('allows quiet work with pings, then recovers a frozen tab once on return', () => {
  vi.useFakeTimers()
  const page = Object.assign(new EventTarget(), { hidden: false })
  vi.stubGlobal('document', page)
  const source = new EventTarget() as EventSource
  const recover = vi.fn()
  watchStream(source, recover)
  for (let n = 0; n < 4; n++) {
    vi.advanceTimersByTime(20_000)
    source.dispatchEvent(new Event('ping'))
  }
  page.hidden = true
  vi.advanceTimersByTime(90_000)
  expect(recover).not.toHaveBeenCalled()
  page.hidden = false
  page.dispatchEvent(new Event('visibilitychange'))
  vi.advanceTimersByTime(90_000)
  expect(recover).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not wake a closed stream while another open connection is stalled', () => {
  vi.useFakeTimers()
  vi.stubGlobal('document', new EventTarget())
  const closed = vi.fn()
  const stalled = vi.fn()
  watchStream(new EventTarget() as EventSource, closed)()
  watchStream(new EventTarget() as EventSource, stalled)
  vi.advanceTimersByTime(60_000)
  expect(closed).not.toHaveBeenCalled()
  expect(stalled).toHaveBeenCalledOnce()
})
