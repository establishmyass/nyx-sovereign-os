/**
 * Her way out, on the owner's screen: which ways there are, what goes where, and what stayed closed. The router keeps
 * the rules and the sign-in of a proxy. A password only passes through here on its way in, and never comes back.
 * @module @nyx-os/web/way-out-routes
 */

import { existsSync } from 'node:fs'
import { askRouter, readWayOut, type Disposer, type NyxHttpServer } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text } from './json-route.ts'

/** Only a server with Docker can close every other way, and only there her workspace has a door. */
const couldHaveOne = (): boolean => (process.env.NYX_WORKSPACE_DOOR ?? '') !== '' && existsSync(process.env.NYX_WORKSPACE_DOOR ?? '')

async function ask(method: 'GET' | 'PUT' | 'POST', path: string, body?: unknown): Promise<object> {
  const wayOut = readWayOut()
  if (wayOut === undefined) throw new RequestError('The way out is off. The owner turns it on, on the server, with: nyx egress on')
  try {
    return await askRouter<object>(wayOut.socket, method, path, body)
  } catch (error) {
    throw new RequestError(error instanceof Error ? error.message : String(error))
  }
}

export function registerWayOutRoutes(http: NyxHttpServer): Disposer[] {
  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/way-out', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, async () => {
          if (readWayOut() === undefined) return { state: couldHaveOne() ? 'off' : 'none' }
          try {
            return { state: 'on', ...await ask('GET', '/status') }
          } catch (error) {
            return { state: 'away', problem: error instanceof Error ? error.message : String(error) }
          }
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/way-out', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => {
          const { proxies, rules } = await readJson(req, 200_000)
          return { state: 'on', ...await ask('PUT', '/settings', { proxies, rules }) }
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/way-out/try', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => ask('POST', `/try?via=${encodeURIComponent(text((await readJson(req, 4096)).via))}`))
      },
    }),
  ]
}
