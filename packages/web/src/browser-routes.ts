/**
 * Her browser for the owner: a picture of what it shows, their hand on it, and the logins that they saved for websites.
 * @module @nyx-os/web/browser-routes
 */

import type { NyxAgentService } from '@nyx-os/agent'
import { LoginError, type HerBrowser, type OwnerInput, type SavedLogin } from '@nyx-os/browser'
import type { Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

const NUMBERS = ['x', 'y', 'deltaX', 'deltaY', 'count'] as const
const WORDS = ['kind', 'text', 'key', 'url', 'button', 'navAction', 'tab', 'page'] as const

export function registerBrowserRoutes(kernel: NyxKernel, http: NyxHttpServer, maxBodyBytes: number): Disposer[] {
  const browser = (): HerBrowser => kernel.require<NyxAgentService>('agent').browser
  /** Many servers run without a browser. That is no fault, so it is an ordinary answer. */
  const trying = async <T>(status: number, work: () => Promise<T>): Promise<T> => {
    try { return await work() } catch (error) { throw new RequestError(error instanceof Error ? error.message : String(error), status) }
  }
  const show = ({ id, site, alsoAt = [], user, hasCode, isHers = false, savedAt }: SavedLogin): object => ({ id, site, alsoAt, user, hasCode, isHers, savedAt })
  const logins = (): object => ({ logins: browser().logins.list().toSorted((a, b) => a.site.localeCompare(b.site)).map(show) })
  const post = (path: string, run: (body: JsonBody) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, maxBodyBytes))) },
  })

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/browser/frame', auth: 'required',
      handler: async (_req, res, url) => {
        const [width = 0, height = 0] = ['width', 'height'].map(name => Number(url.searchParams.get(name)))
        await sendJson(res, () => trying(200, () => browser().frame(width > 0 && height > 0 ? { width, height } : undefined, url.searchParams.get('chat') ?? undefined)))
      },
    }),
    post('/api/browser/input', async (body) => {
      const input: Record<string, unknown> = { isYes: body.isYes === true }
      for (const name of NUMBERS) if (typeof body[name] === 'number') input[name] = body[name]
      for (const name of WORDS) if (typeof body[name] === 'string') input[name] = body[name]
      await trying(400, () => browser().input(input as unknown as OwnerInput))
      return {}
    }),
    http.register({
      kind: 'exact', method: 'GET', path: '/api/logins', auth: 'required',
      handler: async (_req, res) => { await sendJson(res, logins) },
    }),
    // A password goes in here, and none ever comes out again.
    post('/api/logins/save', (body) => {
      try {
        browser().logins.save({ ...(text(body.id) === '' ? {} : { id: text(body.id) }), site: text(body.site), user: text(body.user), password: typeof body.password === 'string' ? body.password : '', ...(typeof body.code === 'string' ? { code: body.code } : {}) })
      } catch (error) {
        if (error instanceof LoginError) throw new RequestError(error.message)
        throw error
      }
      return logins()
    }),
    post('/api/logins/remove', (body) => { browser().logins.remove(text(body.id)); return logins() }),
  ]
}
