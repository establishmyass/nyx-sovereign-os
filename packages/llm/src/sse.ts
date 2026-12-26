/**
 * Zero-dependency Web-Stream SSE data line iterator.
 * @module @nyx-os/llm/sse
 */

export async function* iterateSseData(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  /** Called for every piece that comes, also for the ones that only keep the connection open. */
  onSign?: () => void,
): AsyncGenerator<string, void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let isOver = false
  try {
    while (true) {
      if (signal?.aborted) {
        throw new Error('LLM stream aborted.')
      }
      const { value, done } = await reader.read()
      if (done) {
        isOver = true
        break
      }
      onSign?.()
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const payload = trimmed.slice(5).trim()
        if (payload.length === 0) continue
        if (payload === '[DONE]') isOver = true
        yield payload
      }
    }
    const tail = buffer.trim()
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim()
      if (payload.length > 0) yield payload
    }
  } finally {
    // Whoever stops reading in the middle doesn't want the rest, and the provider charges for it as long as it is sent.
    if (!isOver) void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
