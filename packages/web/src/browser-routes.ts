/**
 * Her browser for the owner: a picture of what it shows, and their hand on it.
 * @module @nyx-os/web/browser-routes
 */

import { captureRawBrowserFrame, dispatchBrowserRemoteInput, type BrowserRemoteInput, type NyxAgentService } from '@nyx-os/agent'
import type { Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson } from './json-route.ts'

const KINDS = ['click', 'wheel', 'text', 'key', 'navigate'] as const
const MOVES = ['back', 'forward', 'reload'] as const

export function registerBrowserRoutes(kernel: NyxKernel, http: NyxHttpServer, maxBodyBytes: number): Disposer[] {
  const cdp = (): string => kernel.require<NyxAgentService>('agent').cdpBaseUrl
  /** Many servers run without a browser. That is no fault, so it is an ordinary answer. */
  const trying = async <T>(status: number, work: () => Promise<T>): Promise<T> => {
    try { return await work() } catch (error) { throw new RequestError(error instanceof Error ? error.message : String(error), status) }
  }

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/browser/frame', auth: 'required',
      handler: async (_req, res, url) => {
        const format = url.searchParams.get('format') === 'jpeg' ? 'jpeg' : 'png'
        await sendJson(res, () => trying(200, () => captureRawBrowserFrame(cdp(), { format, quality: 68 })))
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/browser/input', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => {
          const body = await readJson(req, maxBodyBytes)
          const input: { -readonly [Name in keyof BrowserRemoteInput]: BrowserRemoteInput[Name] } = { kind: KINDS.find(kind => kind === body.kind) ?? 'click' }
          for (const name of ['x', 'y', 'deltaX', 'deltaY'] as const) {
            const value = body[name]
            if (typeof value === 'number') input[name] = value
          }
          for (const name of ['text', 'key', 'url'] as const) {
            const value = body[name]
            if (typeof value === 'string') input[name] = value
          }
          if (body.button === 'left' || body.button === 'right') input.button = body.button
          const move = MOVES.find(name => name === body.navAction)
          if (move !== undefined) input.navOp = move
          const { ok, ...done } = await trying(400, () => dispatchBrowserRemoteInput(cdp(), input))
          if (!ok) throw new RequestError(move === undefined ? 'Her browser can\'t do that.' : 'There is no page to go to.')
          return done
        })
      },
    }),
  ]
}
