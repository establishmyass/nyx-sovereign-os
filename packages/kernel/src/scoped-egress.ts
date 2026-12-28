/** A server-issued routing identity. No upstream credentials enter a profile, a tool result or the environment. */
import { createHash } from 'node:crypto'
import type { SettingsStore } from './settings.ts'
import { askRouter, readWayOut, RouterRejectedError } from './way-out.ts'

export type ScopedDoor = 'browser' | 'workspace'
export interface ScopedRoute { readonly port: number, readonly via: string }
export const scopeOf = (door: ScopedDoor, id: string): string => createHash('sha256').update(JSON.stringify(['nyx-route-v1', door, id])).digest('hex')
const marker = (door: ScopedDoor, id: string): string => `scopedEgress.${scopeOf(door, id)}`
const busy = new Set<string>()

export function routeNeedsReview(door: ScopedDoor, id: string, via: string, settings: SettingsStore): boolean {
  const saved = settings.get(marker(door, id))
  return saved !== undefined && saved !== via
}

function checked(route: ScopedRoute, expected?: string): ScopedRoute {
  if (!route || !Number.isInteger(route.port) || (route.port === 0 ? route.via !== '' : route.port < 18100 || route.port > 18999) ||
      typeof route.via !== 'string' || (expected !== undefined && expected !== route.via)) {
    throw new Error('The dedicated network route could not be verified. Check Network and proxies.')
  }
  return { port: route.port, via: route.via }
}

/** Failure to reach or verify the router never grants permission to use another route. */
export async function scopedEgressPort(door: ScopedDoor, id: string, settings?: SettingsStore): Promise<number> {
  const key = marker(door, id)
  const saved = settings?.get(key)
  const way = readWayOut()
  if (busy.has(key) || saved === true) throw new Error('The network route is being changed or needs confirmation in Network and proxies.')
  if (!way) {
    if (saved || process.env.NYX_EGRESS || process.env.NYX_EGRESS_SOCKET) throw new Error('The assigned proxy is unavailable. Re-enable the network router on the server.')
    return 0
  }
  const result = await askRouter<ScopedRoute>(way.socket, 'GET', `/binding?door=${door}&profile=${scopeOf(door, id)}`)
  if (busy.has(key) || saved !== settings?.get(key)) throw new Error('The network route changed. Try again.')
  return checked(result, typeof saved === 'string' ? saved : undefined).port
}

/** Persist a fail-closed marker first, including across an interrupted update or loss of the router volume. */
export async function setScopedRoute(door: ScopedDoor, id: string, via: string, settings: SettingsStore, before: () => Promise<void>, proxy?: unknown): Promise<ScopedRoute> {
  const way = readWayOut()
  if (!way) throw new Error('Enable the network router on the server with nyx egress on.')
  if (via !== '' && (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(via) || via === 'direct')) throw new Error('Choose a saved proxy, stop, or inherit.')
  const key = marker(door, id)
  if (busy.has(key)) throw new Error('A network change is in progress.')
  busy.add(key)
  try {
    if (via && via !== 'stop') {
      const status = await askRouter<{ proxies?: { name: string }[] }>(way.socket, 'GET', '/status')
      const exists = status.proxies?.some(item => item.name === via) ?? false
      if (proxy === undefined && !exists) throw new Error('Choose an existing proxy or set up a new one.')
      if (proxy !== undefined && exists) throw new Error('There is a proxy with this name already.')
    }
    await before()
    const previous = settings.get(key)
    settings.set(key, true)
    let route: ScopedRoute
    try {
      route = checked(await askRouter<ScopedRoute>(way.socket, 'PUT', '/binding', {
        door, profile: scopeOf(door, id), via, ...(proxy === undefined ? {} : { proxy }),
      }), via)
    } catch (error) {
      // Only an explicit rejection proves that the router did not commit.
      if (error instanceof RouterRejectedError) settings.set(key, previous)
      throw error
    }
    settings.set(key, via)
    return route
  } finally { busy.delete(key) }
}
