/**
 * Connecting a device that may say yes to changes on the server. The code from the server never comes here: the device
 * proves that the owner typed it, and only the program on the server can check that.
 * @module @nyx-os/web/server-care-routes
 */

import { SERVER_CARE_OFF, askServerCare } from '@nyx-os/agent'
import type { CredentialsVault, Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text } from './json-route.ts'

export function registerServerCareRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const door = (): string => kernel.get<CredentialsVault>('vault')?.resolve('NYX_SERVER_CARE_SOCKET') ?? ''
  const ask = async (request: object): Promise<Record<string, unknown>> => {
    try {
      return await askServerCare(door(), request)
    } catch (error) {
      throw new RequestError(error instanceof Error ? error.message : String(error))
    }
  }
  return [
    // Fixed read-only request. Mutations still require the exact device-signed approval in the agent.
    http.register({
      kind: 'exact', method: 'POST', path: '/api/server-care/overview', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, async () => {
          if (!door()) throw new RequestError('Server management is unavailable on this deployment.')
          const { found } = await ask({ do: 'look', what: 'overview' })
          return { overview: found }
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'GET', path: '/api/server-care', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, async () => {
          // Elsewhere, such as on the owner's own computer, there is no such program.
          if (door() === '') return { state: 'none', devices: [] }
          try {
            return { state: 'on', ...await ask({ do: 'status' }) }
          } catch (error) {
            const problem = error instanceof Error ? error.message : String(error)
            return problem === SERVER_CARE_OFF ? { state: 'off', devices: [] } : { state: 'broken', devices: [], problem }
          }
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/server-care/device', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => {
          const body = await readJson(req, 4096)
          return ask({ do: 'pair', name: text(body.name), key: text(body.key), proof: text(body.proof) })
        })
      },
    }),
  ]
}
