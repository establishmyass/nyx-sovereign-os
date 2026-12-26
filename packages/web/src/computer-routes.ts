/**
 * The owner's computers that she may use: connect one with six digits, see which are there and what she does on them,
 * take mouse and keyboard, and stop her.
 * @module @nyx-os/web/computer-routes
 */

import type { Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import type { NyxMeshService } from '@nyx-os/mesh'
import type { ComputerTarget } from '@nyx-os/slots'
import { wants } from './ability-routes.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

/** What these pages need of the service in `@nyx-os/computer`. */
interface Computers {
  connected(): Promise<readonly ComputerTarget[]>
  status(target: string): object | undefined
  takeOver(target: string, isTheirs: boolean): Promise<void>
  stopAt(target: string): Promise<boolean>
}

export function registerComputerRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const mesh = (): NyxMeshService => kernel.require<NyxMeshService>('mesh')
  const computers = (): Computers => kernel.require<Computers>('computer')
  const post = (path: string, run: (body: JsonBody) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 4096))) },
  })

  return [
    http.register({
      kind: 'exact', method: 'GET', path: '/api/computers', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, async () => {
          const there = new Map((await kernel.get<Computers>('computer')?.connected() ?? []).map(target => [target.id, target]))
          return {
            computers: (kernel.get<NyxMeshService>('mesh')?.listNodes() ?? []).map(({ id, name, platform, lastSeenAt }) => {
              const now = there.get(id)
              return { id, name, platform, lastSeenAt, isOnline: now !== undefined, missing: now?.missing ?? '', use: kernel.get<Computers>('computer')?.status(id) ?? null }
            }),
          }
        })
      },
    }),
    // Whoever connects a computer wants her to use it.
    post('/api/computers/pair', () => { wants(kernel, 'computer-use'); return { code: mesh().createPairingCode().code } }),
    post('/api/computers/remove', body => ({ removed: mesh().removeNode(text(body.id)) })),
    post('/api/computers/hands', async (body) => {
      if (body.to !== 'owner' && body.to !== 'her') throw new RequestError('Say who gets mouse and keyboard.')
      try { await computers().takeOver(text(body.id), body.to === 'owner') } catch (error) { throw new RequestError(error instanceof Error ? error.message : String(error), 409) }
      return {}
    }),
    post('/api/computers/stop', async body => ({ stopped: await computers().stopAt(text(body.id)) })),
  ]
}
