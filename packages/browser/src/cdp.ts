/**
 * Speaks the Chrome DevTools Protocol over one line, with a session for each page and each frame of another site.
 * @module @nyx-os/browser/cdp
 */

import { openWire, type BrowserAddress, type Wire } from './wire.ts'

// oxlint-disable-next-line typescript/no-explicit-any -- The protocol has hundreds of answers. Each place reads what it needs.
export type Answer = Record<string, any>
export type Listener = (method: string, params: Answer, session: string) => void

export class PageError extends Error {}

export class Connection {
  private wire: Wire | undefined
  private count = 0
  private readonly waiting = new Map<number, { readonly done: (answer: Answer) => void, readonly fail: (error: Error) => void }>()
  private readonly listener: Listener
  isOpen = false

  constructor(listener: Listener) { this.listener = listener }

  async open(address: BrowserAddress, onClose: () => void): Promise<void> {
    this.wire = await openWire(address, {
      message: (text) => { this.read(text) },
      close: () => {
        this.isOpen = false
        for (const { fail } of this.waiting.values()) fail(new Error('Her browser closed the line.'))
        this.waiting.clear()
        onClose()
      },
    })
    this.isOpen = true
  }

  private read(text: string): void {
    let said: { id?: number, method?: string, params?: Answer, result?: Answer, error?: { message?: string }, sessionId?: string }
    try { said = JSON.parse(text) as typeof said } catch { return }
    if (said.id === undefined) { if (said.method !== undefined) this.listener(said.method, said.params ?? {}, said.sessionId ?? ''); return }
    const wait = this.waiting.get(said.id)
    this.waiting.delete(said.id)
    if (said.error === undefined) wait?.done(said.result ?? {})
    else wait?.fail(new Error(said.error.message ?? 'Her browser refused this.'))
  }

  send(method: string, params: Answer = {}, session = '', timeoutMs = 15_000): Promise<Answer> {
    if (this.wire === undefined || !this.isOpen) return Promise.reject(new Error('Her browser closed the line.'))
    const id = this.count += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new PageError(`The page didn't answer in time (${method}).`)) }, timeoutMs)
      this.waiting.set(id, { done: (answer) => { clearTimeout(timer); resolve(answer) }, fail: (error) => { clearTimeout(timer); reject(error) } })
      this.wire?.send(JSON.stringify({ id, method, params, ...(session === '' ? {} : { sessionId: session }) }))
    })
  }

  close(): void { this.wire?.close() }
}
