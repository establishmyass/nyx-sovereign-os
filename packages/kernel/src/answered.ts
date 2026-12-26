/**
 * Waits for somebody else's code, and not for longer than was said. A signal alone only asks to stop, and a program that
 * doesn't listen to it would hold up everything behind it.
 * @module @nyx-os/kernel/answered
 */

const reasonOf = ({ reason }: AbortSignal): Error => reason instanceof Error && reason.name !== 'TimeoutError' ? reason : new Error('It gave no answer in time.')

/** @param late what to do with an answer that comes after nobody waits any more, such as closing what it opened */
export function answered<T>(work: Promise<T>, signal: AbortSignal, late?: (answer: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let isOver = false
    const stop = (): void => { isOver = true; reject(reasonOf(signal)) }
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    work.then(
      (answer) => { signal.removeEventListener('abort', stop); if (isOver) late?.(answer); else resolve(answer) },
      (error: unknown) => { signal.removeEventListener('abort', stop); reject(error instanceof Error ? error : new Error('It failed, and said nothing that makes sense.')) },
    )
  })
}
