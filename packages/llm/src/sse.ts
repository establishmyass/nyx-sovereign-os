/**
 * Web-stream SSE framing. An event ends at a blank line, not at the end of a network chunk or a data field.
 * @module @nyx-os/llm/sse
 */

export async function* iterateSseData(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  /** Heartbeats count as signs of life, even though they don't produce an event. */
  onSign?: () => void,
): AsyncGenerator<string, void> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const data: string[] = []
  let partial = ''
  let afterCR = false
  let ended = false
  // A custom transport may not wire the request signal to its response body.
  const cancel = (): void => { void reader.cancel().catch(() => undefined) }
  if (signal?.aborted) cancel()
  else signal?.addEventListener('abort', cancel, { once: true })
  try {
    while (!ended) {
      signal?.throwIfAborted()
      const { value, done } = await reader.read()
      signal?.throwIfAborted()
      if (!done) onSign?.()
      ended = done
      let text = decoder.decode(value, { stream: !done })
      if (!done && text === '') continue
      if (afterCR && text.startsWith('\n')) text = text.slice(1)
      afterCR = text.endsWith('\r')
      const lines = text.split(/\r\n|\r|\n/)
      lines[0] = partial + lines[0]
      // Some compatible gateways omit the last blank line. The driver still checks the terminal event.
      if (done) lines.push('')
      else partial = lines.pop() ?? ''
      for (const line of lines) {
        if (line === '') {
          if (data.length === 0) continue
          const event = data.join('\n').trim()
          data.length = 0
          if (event !== '') {
            signal?.throwIfAborted()
            yield event
          }
        } else if (line === 'data' || line.startsWith('data:')) {
          data.push(line.slice(line[5] === ' ' ? 6 : 5))
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (!ended && !signal?.aborted) cancel()
    reader.releaseLock()
  }
}
