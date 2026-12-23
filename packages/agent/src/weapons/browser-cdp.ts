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

export async function captureRawBrowserFrame(
  cdpBaseUrl: string,
): Promise<{ ok: boolean; mimeType: string; dataBase64: string; url: string; title: string }> {
  const base = cdpBaseUrl.replace(/\/+$/, '')
  const listRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(8_000) })
  if (!listRes.ok) throw new Error(`CDP endpoint ${base} returned HTTP ${listRes.status}`)
  const targets = await listRes.json() as CdpTarget[]
  const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets.find(t => t.webSocketDebuggerUrl)
  if (page?.webSocketDebuggerUrl === undefined) throw new Error('No debuggable CDP page target available.')
  const client = new MinimalCdpClient(page.webSocketDebuggerUrl)
  await client.connect()
  try {
    await client.send('Page.enable')
    const shot = await client.send('Page.captureScreenshot', { format: 'png' })
    const b64 = typeof shot.data === 'string' ? shot.data : ''
    return {
      ok: b64.length > 0,
      mimeType: 'image/png',
      dataBase64: b64,
      url: page.url ?? '',
      title: page.title ?? '',
    }
  } finally {
    client.close()
  }
}

export async function dispatchBrowserRemoteInput(
  cdpBaseUrl: string,
  input: { readonly kind: 'click' | 'text' | 'key'; readonly x?: number; readonly y?: number; readonly text?: string; readonly key?: string },
): Promise<{ ok: boolean }> {
  const base = cdpBaseUrl.replace(/\/+$/, '')
  const listRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(8_000) })
  if (!listRes.ok) throw new Error(`CDP endpoint ${base} returned HTTP ${listRes.status}`)
  const targets = await listRes.json() as CdpTarget[]
  const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets.find(t => t.webSocketDebuggerUrl)
  if (page?.webSocketDebuggerUrl === undefined) throw new Error('No debuggable CDP page target available.')
  const client = new MinimalCdpClient(page.webSocketDebuggerUrl)
  await client.connect()
  try {
    if (input.kind === 'click' && typeof input.x === 'number' && typeof input.y === 'number') {
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: input.x, y: input.y, button: 'left', clickCount: 1 })
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: input.x, y: input.y, button: 'left', clickCount: 1 })
      return { ok: true }
    }
    if (input.kind === 'text' && typeof input.text === 'string') {
      await client.send('Input.insertText', { text: input.text })
      return { ok: true }
    }
    if (input.kind === 'key' && typeof input.key === 'string') {
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: input.key })
      await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: input.key })
      return { ok: true }
    }
    return { ok: false }
  } finally {
    client.close()
  }
}

export interface BrowserCdpHooks {
  readonly resolveVaultSecret?: (name: string) => string | undefined
  readonly onHumanTakeover?: (info: { readonly url: string; readonly reason: string; readonly sessionId: string }) => Promise<{ approved: boolean; note?: string }>
}

export async function executeBrowserCdpAction(
  args: Record<string, unknown>,
  cdpBaseUrl: string,
  hooks: BrowserCdpHooks = {},
  sessionId: string = 'browser',
): Promise<Record<string, unknown>> {
  const op = String(args.op ?? 'status')
  const base = cdpBaseUrl.replace(/\/+$/, '')
  const listRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(8_000) })
  if (!listRes.ok) {
    throw new Error(`CDP endpoint ${base} returned HTTP ${listRes.status}`)
  }
  const targets = await listRes.json() as CdpTarget[]
  const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets.find(t => t.webSocketDebuggerUrl)
  if (op === 'status' || op === 'tabs') {
    return { ok: true, op, cdpBaseUrl: base, targets: targets.map(t => ({ id: t.id, title: t.title, url: t.url, type: t.type })) }
  }
  if (op === 'request_human_takeover') {
    const reason = String(args.reason ?? 'Login, 2FA, or manual confirmation required.')
    const url = page?.url ?? ''
    if (hooks.onHumanTakeover !== undefined) {
      const outcome = await hooks.onHumanTakeover({ url, reason, sessionId })
      return { ok: outcome.approved, op, url, reason, ...(outcome.note ? { note: outcome.note } : {}) }
    }
    return { ok: true, op, status: 'awaiting-takeover', url, reason }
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
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        try {
          const ready = await client.send('Runtime.evaluate', {
            expression: 'document.readyState',
            returnByValue: true,
          })
          const state = (ready.result as { value?: string } | undefined)?.value
          if (state === 'complete' || state === 'interactive') break
        } catch {
          // Navigation may reset execution context transiently.
        }
        await new Promise(resolve => setTimeout(resolve, 150))
      }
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
    if (op === 'som_mark') {
      const showOverlay = args.overlay !== false
      const expr = `(() => {
        const prev = document.getElementById('__nyx_som_overlay__');
        if (prev) prev.remove();
        const rawEls = [...document.querySelectorAll('a,button,input,textarea,select,[role="button"]')];
        const visible = [];
        for (const el of rawEls) {
          const r = el.getBoundingClientRect();
          if (r.width <= 2 || r.height <= 2) continue;
          const style = getComputedStyle(el);
          if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity || '1') === 0) continue;
          if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) continue;
          visible.push({ el, r });
          if (visible.length >= 60) break;
        }
        let overlay = null;
        if (${showOverlay ? 'true' : 'false'}) {
          overlay = document.createElement('div');
          overlay.id = '__nyx_som_overlay__';
          overlay.style.cssText = 'pointer-events:none;position:fixed;inset:0;z-index:2147483647;font:700 11px/1 monospace;';
          document.documentElement.appendChild(overlay);
        }
        const marks = visible.map(({ el, r }, i) => {
          const markId = String(i + 1);
          el.setAttribute('data-nyx-mark', markId);
          if (overlay) {
            const badge = document.createElement('span');
            badge.textContent = '[' + markId + ']';
            badge.style.cssText = 'position:fixed;left:' + Math.max(0, Math.round(r.left)) + 'px;top:' + Math.max(0, Math.round(r.top)) + 'px;background:#e11d48;color:#fff;padding:1px 3px;border-radius:3px;box-shadow:0 1px 2px rgba(0,0,0,.6);';
            overlay.appendChild(badge);
          }
          return {
            markId,
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute('type') || '',
            label: (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80),
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          };
        });
        const loginWallDetected = Boolean(
          document.querySelector('input[type="password"], input[autocomplete="one-time-code"], iframe[src*="captcha"], iframe[src*="turnstile"]')
        );
        return JSON.stringify({ title: document.title, url: location.href, loginWallDetected, overlayRendered: Boolean(overlay), marks });
      })()`
      const evaluated = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true })
      const val = (evaluated.result as { value?: string } | undefined)?.value ?? '{}'
      return { ok: true, op, ...(JSON.parse(val) as Record<string, unknown>) }
    }
    if (op === 'click_mark') {
      const markId = String(args.markId ?? '')
      const expr = `(() => { const el = document.querySelector('[data-nyx-mark=' + ${JSON.stringify(markId)} + ']'); if (!el) return false; el.click(); return true; })()`
      const evaluated = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true })
      return { ok: (evaluated.result as { value?: boolean } | undefined)?.value === true, op, markId }
    }
    if (op === 'click') {
      const selector = String(args.selector ?? '')
      const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`
      const evaluated = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true })
      return { ok: (evaluated.result as { value?: boolean } | undefined)?.value === true, op, selector }
    }
    if (op === 'type') {
      const markId = typeof args.markId === 'string' && args.markId.length > 0 ? args.markId : undefined
      const selector = markId !== undefined ? `[data-nyx-mark="${markId}"]` : String(args.selector ?? '')
      const secretRef = typeof args.secretRef === 'string' && args.secretRef.trim().length > 0 ? args.secretRef.trim() : undefined
      const resolvedText = secretRef !== undefined
        ? (hooks.resolveVaultSecret?.(secretRef) ?? '')
        : String(args.text ?? '')
      if (secretRef !== undefined) {
        if (resolvedText.length === 0) throw new Error(`Vault secretRef "${secretRef}" not found.`)
        const focusExpr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); return true; })()`
        const focused = await client.send('Runtime.evaluate', { expression: focusExpr, returnByValue: true })
        if ((focused.result as { value?: boolean } | undefined)?.value !== true) {
          return { ok: false, op, selector, secretRefUsed: true }
        }
        // Inject via CDP Input.insertText so secret values never appear in JS source or tool outputs.
        await client.send('Input.insertText', { text: resolvedText })
        return { ok: true, op, selector, secretRefUsed: true, redacted: true }
      }
      const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.value = ${JSON.stringify(resolvedText)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`
      const evaluated = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true })
      return { ok: (evaluated.result as { value?: boolean } | undefined)?.value === true, op, selector }
    }
    if (op === 'press_key') {
      const key = String(args.key ?? 'Enter')
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key })
      await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key })
      return { ok: true, op, key }
    }
    if (op === 'scroll') {
      const deltaY = Number.isFinite(Number(args.deltaY)) ? Number(args.deltaY) : 600
      const evaluated = await client.send('Runtime.evaluate', {
        expression: `(() => { window.scrollBy(0, ${JSON.stringify(deltaY)}); return Math.round(window.scrollY); })()`,
        returnByValue: true,
      })
      return { ok: true, op, deltaY, scrollY: (evaluated.result as { value?: number } | undefined)?.value ?? 0 }
    }
    if (op === 'wait_for') {
      const timeoutMs = Math.min(15_000, Math.max(200, Number(args.timeoutMs ?? 5000)))
      const selector = typeof args.selector === 'string' && args.selector.trim().length > 0 ? args.selector.trim() : undefined
      const text = typeof args.text === 'string' && args.text.length > 0 ? args.text : undefined
      if (selector === undefined && text === undefined) {
        throw new Error('browser_cdp wait_for requires selector or text.')
      }
      const checkExpr = selector !== undefined
        ? `Boolean(document.querySelector(${JSON.stringify(selector)}))`
        : `Boolean(document.body && document.body.innerText.includes(${JSON.stringify(text)}))`
      const deadline = Date.now() + timeoutMs
      let matched = false
      while (Date.now() < deadline) {
        const res = await client.send('Runtime.evaluate', { expression: checkExpr, returnByValue: true })
        if ((res.result as { value?: boolean } | undefined)?.value === true) {
          matched = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      return { ok: matched, op, ...(selector ? { selector } : {}), ...(text ? { text } : {}) }
    }
    if (op === 'evaluate') {
      const expression = String(args.expression ?? '')
      const evaluated = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      return { ok: true, op, result: (evaluated.result as { value?: unknown } | undefined)?.value ?? null }
    }
    if (op === 'screenshot') {
      const shot = await client.send('Page.captureScreenshot', { format: 'png' })
      const b64 = typeof shot.data === 'string' ? shot.data : ''
      return {
        ok: true,
        op,
        format: 'png',
        bytes: Math.floor((b64.length * 3) / 4),
        __nyxAttachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: b64, label: 'browser_cdp screenshot' }],
      }
    }
    throw new Error(`Unsupported browser_cdp op "${op}".`)
  } finally {
    client.close()
  }
}

export function createBrowserCdpTool(
  defaultCdpUrl: string = process.env.NYX_CDP_URL || 'http://127.0.0.1:9222',
  hooks: BrowserCdpHooks = {},
): NyxTool {
  return defineTool({
    name: 'browser_cdp',
    description: 'Control an authorized Chromium browser via zero-dep Node 24 WebSocket CDP with visual Set-of-Mark overlays, navigation readiness wait, scroll/wait_for, Vault secretRef autofill, screenshots, and human login takeover.',
    parameters: {
      op: {
        type: 'string',
        required: true,
        enum: ['status', 'navigate', 'snapshot', 'som_mark', 'click_mark', 'click', 'type', 'press_key', 'scroll', 'wait_for', 'tabs', 'evaluate', 'screenshot', 'request_human_takeover'],
      },
      url: { type: 'string' },
      selector: { type: 'string' },
      markId: { type: 'string' },
      text: { type: 'string' },
      secretRef: { type: 'string' },
      key: { type: 'string' },
      deltaY: { type: 'number' },
      timeoutMs: { type: 'integer' },
      overlay: { type: 'boolean' },
      reason: { type: 'string' },
      expression: { type: 'string' },
      cdpUrl: { type: 'string' },
    },
    execute: async (args, callCtx) => executeBrowserCdpAction(
      args,
      typeof args.cdpUrl === 'string' && args.cdpUrl.trim().length > 0 ? args.cdpUrl.trim() : defaultCdpUrl,
      hooks,
      callCtx.sessionId,
    ),
  })
}
