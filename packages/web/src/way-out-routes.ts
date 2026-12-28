/**
 * Her way out, on the owner's screen: which ways there are, what goes where, and what stayed closed. The router keeps
 * the rules and the sign-in of a proxy. A password only passes through here on its way in, and never comes back.
 * @module @nyx-os/web/way-out-routes
 */

import { existsSync } from 'node:fs'
import type { NyxAgentService } from '@nyx-os/agent'
import type { NyxCodingService } from '@nyx-os/coding'
import { askRouter, readWayOut, scopeOf, setScopedRoute, routeNeedsReview, type NyxKernel, type SettingsStore, type Disposer, type NyxHttpServer } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text } from './json-route.ts'

/** Only a server with network isolation can close every other way, and only there her workspace has a door. */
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

export function registerWayOutRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const agent = (): NyxAgentService => kernel.require<NyxAgentService>('agent')
  const coding = (): NyxCodingService => kernel.require<NyxCodingService>('coding')
  const show = (status: { bindings?: { door: string, profile: string, via: string }[] }): object => {
    const { bindings, ...rest } = status
    if (!Array.isArray(bindings)) return rest
    const byProfile = new Map(bindings.map(entry => [entry.profile, entry]))
    const settings = kernel.require<SettingsStore>('settings')
    const target = (door: 'browser' | 'workspace', id: string, name: string) => {
      const binding = byProfile.get(scopeOf(door, id))
      const via = binding?.door === door ? binding.via : ''
      return { door, id, name, via, ...(routeNeedsReview(door, id, via, settings) ? { needsReview: true } : {}) }
    }
    return { ...rest, targets: [
      target('browser', '', 'Nyx'),
      ...agent().listTeammates().map(bot => target('browser', bot.id, bot.name)),
      ...coding().agents().map(item => target('workspace', item.id, item.name)),
    ] }
  }
  return [
    http.register({
      kind: 'exact', method: 'POST', path: '/api/way-out/binding', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => {
          const { door, id, via, proxy } = await readJson(req, 8192)
          if (typeof id !== 'string' || typeof via !== 'string' || (door !== 'browser' && door !== 'workspace')) throw new RequestError('Choose a browser or coding agent and a route.')
          try {
            if (door === 'browser') await agent().bindBrowser(id, via, proxy)
            else {
              const item = coding().agents().find(entry => entry.id === id)
              if (!item) throw new Error('Unknown coding agent.')
              await setScopedRoute('workspace', id, via, kernel.require<SettingsStore>('settings'), async () => {
                if (item.isWorking || coding().signInView?.agent === id) throw new Error('Finish the current job or sign-in before changing this route.')
              }, proxy)
            }
          } catch (error) { throw new RequestError(error instanceof Error ? error.message : 'Could not set this route.') }
          return { state: 'on', ...show(await ask('GET', '/status')) }
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'GET', path: '/api/way-out', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, async () => {
          if (readWayOut() === undefined) return { state: couldHaveOne() ? 'off' : 'none' }
          try {
            return { state: 'on', ...show(await ask('GET', '/status')) }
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
          // A retired Bot can't be reopened to detach its proxy. Keep its old port closed.
          if (Array.isArray(proxies)) {
            const status = await ask('GET', '/status') as { bindings?: { door: string, profile: string, via: string }[] }
            const current = new Set(['', ...agent().listTeammates().map(bot => bot.id)].map(id => scopeOf('browser', id)))
            for (const { door, profile, via } of status.bindings ?? []) {
              if (door === 'browser' && via && via !== 'stop' && !current.has(profile) && !proxies.some(p => p?.name === via)) {
                await ask('PUT', '/binding', { door, profile, via: 'stop' })
              }
            }
          }
          return { state: 'on', ...show(await ask('PUT', '/settings', { proxies, rules })) }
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
