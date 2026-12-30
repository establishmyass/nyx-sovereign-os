/**
 * The owner's computers that she may use: connect one with six digits, see which are there and what she does on them,
 * take mouse and keyboard, and stop her.
 * @module @nyx-os/web/computer-routes
 */

import type { AbilityRegistry, Disposer, NyxHttpServer, NyxKernel, SettingsStore } from '@nyx-os/kernel'
import type { NyxMeshService } from '@nyx-os/mesh'
import { readPolicy } from '@nyx-os/sentinel'
import type { ComputerTarget } from '@nyx-os/slots'
import { wants } from './ability-routes.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'

/** What these pages need of the service in `@nyx-os/computer`. */
interface Computers {
  connected(): Promise<readonly ComputerTarget[]>
  targets(only?: string): Promise<readonly (ComputerTarget & { readonly apps: readonly string[] })[]>
  status(target: string): { readonly sessionId: string } | undefined
  takeOver(target: string, isTheirs: boolean): Promise<void>
  stopAt(target: string): Promise<boolean>
}

/** The desktop in a container on the server, by the service in `@nyx-os/adapters`. */
interface ServerDesktop {
  frame(mark: string): Promise<{ readonly mark: string, readonly png?: Buffer, readonly width?: number, readonly height?: number }>
  input(what: Readonly<Record<string, unknown>>): Promise<void>
}
const DESKTOP_ID = 'server-desktop'

function devicesDenied(kernel: NyxKernel): boolean {
  const store = kernel.get<SettingsStore>('settings')
  return store !== undefined && readPolicy(store).some(group => group.id === 'devices' && group.choice === 'deny')
}

/** Recheck a paired computer for every request. Drafts may survive a removal and re-pair. */
export async function checkPairedComputer(kernel: NyxKernel, sessionId: string, id: unknown, pairedAt?: number): Promise<string> {
  if (sessionId === '' || typeof id !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(id) || id === DESKTOP_ID) {
    throw new RequestError('Select a paired computer first.')
  }
  const service = kernel.get<Computers>('computer')
  const pairing = () => !devicesDenied(kernel) && kernel.get<AbilityRegistry>('abilities')?.isOn('computer-use') === true
    ? kernel.get<NyxMeshService>('mesh')?.listNodes().find(node => node.id === id) : undefined
  const before = pairing()
  const target = before ? (await service?.connected().catch(() => []))?.find(pc => pc.id === id) : undefined
  // A lookup can finish after the capability was disabled or this ID was paired anew.
  const after = pairing()
  const use = service?.status(id)
  if (!before || !after || (pairedAt !== undefined && before.createdAt !== pairedAt) || before.createdAt !== after.createdAt || before.secretRef !== after.secretRef ||
    target === undefined || target.missing !== undefined || (use !== undefined && use.sessionId !== sessionId)) {
    throw new RequestError('The selected computer is offline or unavailable.', 409)
  }
  return id
}

export function registerComputerRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const mesh = (): NyxMeshService => kernel.require<NyxMeshService>('mesh')
  const computers = (): Computers => kernel.require<Computers>('computer')
  const desktop = (): ServerDesktop => {
    const found = kernel.get<ServerDesktop>('serverDesktop')
    if (found === undefined) throw new RequestError('There is no desktop on this server.', 404)
    return found
  }
  /** Many servers run without it. That is no fault, so it is an ordinary answer. */
  const trying = async <T>(status: number, work: () => Promise<T>): Promise<T> => {
    try { return await work() } catch (error) { throw error instanceof RequestError ? error : new RequestError(error instanceof Error ? error.message : String(error), status) }
  }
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
          const own = there.get(DESKTOP_ID)
          const denied = devicesDenied(kernel)
          const isAllowed = !denied && kernel.get<AbilityRegistry>('abilities')?.isOn('computer-use') === true
          return {
            isAllowed, denied,
            desktop: own === undefined ? null : { id: own.id, name: own.name, isAllowed, missing: own.missing ?? '', use: kernel.get<Computers>('computer')?.status(own.id) ?? null },
            computers: (kernel.get<NyxMeshService>('mesh')?.listNodes() ?? []).map(({ id, name, platform, lastSeenAt, createdAt }) => {
              const now = there.get(id)
              return { id, name, platform, lastSeenAt, ...(now ? { pairedAt: createdAt } : {}), isOnline: now !== undefined, missing: now?.missing ?? '', use: kernel.get<Computers>('computer')?.status(id) ?? null }
            }),
          }
        })
      },
    }),
    // What the desktop on the server shows. Without a picture, nothing changed since the one that the app has.
    http.register({
      kind: 'exact', method: 'GET', path: '/api/computers/screen', auth: 'required',
      handler: async (_req, res, url) => {
        await sendJson(res, () => trying(200, async () => {
          const { mark, png, width, height } = await desktop().frame(url.searchParams.get('mark') ?? '')
          return png === undefined ? { mark } : { mark, width, height, mimeType: 'image/png', dataBase64: png.toString('base64') }
        }))
      },
    }),
    post('/api/computers/hand', async (body) => { await trying(400, () => desktop().input(body)); return {} }),
    post('/api/computers/apps', async body => {
      const { pairedAt, id } = body
      if (typeof pairedAt !== 'number' || !Number.isSafeInteger(pairedAt)) throw new RequestError('Select a paired computer first.')
      const target = await checkPairedComputer(kernel, 'app-main', id, pairedAt)
      const [pc] = await trying(409, () => computers().targets(target))
      await checkPairedComputer(kernel, 'app-main', target, pairedAt)
      if (!pc || pc.id !== target || pc.missing) throw new RequestError('Could not load apps. Check the desktop and try again.', 409)
      return { apps: pc.apps }
    }),
    post('/api/computers/allow', () => { wants(kernel, 'computer-use'); return {} }),
    // Opening or cancelling a pairing dialog must not change the owner's permission settings.
    kernel.on('mesh:paired', () => wants(kernel, 'computer-use')),
    post('/api/computers/pair', () => {
      const { code, receipt } = mesh().createPairingCode()
      return { code, receipt }
    }),
    post('/api/computers/pairing', body => mesh().pairingStatus(text(body.receipt), body.cancel === true)),
    post('/api/computers/remove', body => ({ removed: mesh().removeNode(text(body.id)) })),
    post('/api/computers/hands', async (body) => {
      if (body.to !== 'owner' && body.to !== 'her') throw new RequestError('Say who gets mouse and keyboard.')
      try { await computers().takeOver(text(body.id), body.to === 'owner') } catch (error) { throw new RequestError(error instanceof Error ? error.message : String(error), 409) }
      return {}
    }),
    post('/api/computers/stop', async body => ({ stopped: await computers().stopAt(text(body.id)) })),
  ]
}
