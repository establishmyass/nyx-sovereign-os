/**
 * Zero-dependency Node 24 WebSocket Chrome DevTools Protocol (CDP) browser weapon.
 * Supports `status`, `navigate`, `snapshot`, `click`, `type`, `evaluate`, and `screenshot`.
 * @module @nyx-os/agent/weapons/browser-cdp
 */

import { defineTool, type NyxTool } from '@nyx-os/kernel'

export interface CdpTarget {
  readonly id?: string
  readonly title?: string
  readonly url?: string
  readonly type?: string
  readonly webSocketDebuggerUrl?: string
}

export class MinimalCdpClient {
  private readonly wsUrl: string
  private readonly timeoutMs: number
  private ws: WebSocket | undefined
  private seq = 0
  private readonly pending = new Map<number, {
    resolve: (val: Record<string, unknown>) => void
    reject: (err: Error) => void
  }>()

  constructor(wsUrl: string, timeoutMs: number = 15_000) {
    this.wsUrl = wsUrl
    this.timeoutMs = timeoutMs
  }

  async connect(): Promise<void> {
    if (typeof WebSocket === 'undefined') {
      throw new Error('Global WebSocket is unavailable in this Node runtime (requires Node 22+/24).')
    }
    const ws = new WebSocket(this.wsUrl)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close()
        reject(new Error(`CDP WebSocket connect timeout (${this.timeoutMs}ms)`))
      }, this.timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('CDP WebSocket connection failed.'))
      }, { once: true })
    })
    ws.addEventListener('message', (event) => {
      try {
        const raw = typeof event.data === 'string' ? event.data : String(event.data)
        const parsed = JSON.parse(raw) as {
          id?: number
          result?: Record<string, unknown>
          error?: { message?: string }
        }
        if (typeof parsed.id === 'number') {
          const waiter = this.pending.get(parsed.id)
          if (waiter !== undefined) {
            this.pending.delete(parsed.id)
            if (parsed.error !== undefined) {
              waiter.reject(new Error(parsed.error.message ?? 'CDP error'))
            } else {
              waiter.resolve(parsed.result ?? {})
            }
          }
        }
      } catch {
        // Ignore malformed events.
      }
    })
    this.ws = ws
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.ws === undefined) throw new Error('CDP client not connected.')
    const id = ++this.seq
    const payload = JSON.stringify({ id, method, params })
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP command "${method}" timed out.`))
      }, this.timeoutMs)
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val) },
        reject: (err) => { clearTimeout(timer); reject(err) },
      })
      this.ws?.send(payload)
    })
  }

  close(): void {
    for (const waiter of this.pending.values()) {
      waiter.reject(new Error('CDP connection closed.'))
    }
    this.pending.clear()
    this.ws?.close()
    this.ws = undefined
  }
}

export async function executeBrowserCdpAction(
  args: Record<string, unknown>,
  cdpBaseUrl: string,
): Promise<Record<string, unknown>> {
  const op = String(args.op ?? 'status')
  const base = cdpBaseUrl.replace(/\/+$/, '')
  const listRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(8_000) })
  if (!listRes.ok) {
    throw new Error(`CDP endpoint ${base} returned HTTP ${listRes.status}`)
  }
  const targets = await listRes.json() as CdpTarget[]
  const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets.find(t => t.webSocketDebuggerUrl)
  if (op === 'status') {
    return { ok: true, cdpBaseUrl: base, targets: targets.map(t => ({ id: t.id, title: t.title, url: t.url, type: t.type })) }
  }
  if (page?.webSocketDebuggerUrl === undefined) {
    throw new Error('No debuggable CDP page target available.')
  }
  const client = new MinimalCdpClient(page.webSocketDebuggerUrl)
  await client.connect()
  try {
    await client.send('Page.enable')
    await client.send('Runtime.enable')
    if (op === 'navigate') {
      const url = String(args.url ?? '').trim()
      if (!/^https?:\/\//i.test(url)) throw new Error('browser_cdp navigate requires an http/https URL.')
      const res = await client.send('Page.navigate', { url })
      return { ok: true, op, url, frameId: res.frameId ?? null }
    }
    if (op === 'snapshot') {
      const evaluated = await client.send('Runtime.evaluate', {
        expression: 'JSON.stringify({ title: document.title, url: location.href, text: (document.body?.innerText || "").slice(0, 8000) })',
        returnByValue: true,
      })
      const val = (evaluated.result as { value?: string } | undefined)?.value ?? '{}'
      return { ok: true, op, snapshot: JSON.parse(val) as unknown }
    }
    if (op === 'click') {
      const selector = String(args.selector ?? '')
      const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`
      const evaluated = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true })
      return { ok: (evaluated.result as { value?: boolean } | undefined)?.value === true, op, selector }
    }
    if (op === 'type') {
      const selector = String(args.selector ?? '')
      const text = String(args.text ?? '')
      const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`
      const evaluated = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true })
      return { ok: (evaluated.result as { value?: boolean } | undefined)?.value === true, op, selector }
    }
    if (op === 'evaluate') {
      const expression = String(args.expression ?? '')
      const evaluated = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      return { ok: true, op, result: (evaluated.result as { value?: unknown } | undefined)?.value ?? null }
    }
    if (op === 'screenshot') {
      const shot = await client.send('Page.captureScreenshot', { format: 'png' })
      const b64 = typeof shot.data === 'string' ? shot.data : ''
      return { ok: true, op, format: 'png', bytes: Math.floor((b64.length * 3) / 4), previewBase64Prefix: b64.slice(0, 128) }
    }
    throw new Error(`Unsupported browser_cdp op "${op}".`)
  } finally {
    client.close()
  }
}

export function createBrowserCdpTool(defaultCdpUrl: string = process.env.NYX_CDP_URL || 'http://127.0.0.1:9222'): NyxTool {
  return defineTool({
    name: 'browser_cdp',
    description: 'Control an authorized Chromium browser via zero-dep Node 24 WebSocket CDP (status, navigate, snapshot, click, type, evaluate, screenshot).',
    parameters: {
      op: { type: 'string', required: true, enum: ['status', 'navigate', 'snapshot', 'click', 'type', 'evaluate', 'screenshot'] },
      url: { type: 'string' },
      selector: { type: 'string' },
      text: { type: 'string' },
      expression: { type: 'string' },
      cdpUrl: { type: 'string' },
    },
    execute: async args => executeBrowserCdpAction(
      args,
      typeof args.cdpUrl === 'string' && args.cdpUrl.trim().length > 0 ? args.cdpUrl.trim() : defaultCdpUrl,
    ),
  })
}
