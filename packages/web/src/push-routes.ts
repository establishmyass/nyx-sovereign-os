/**
 * Alerts for the owner's devices: turning them on and off, the open line of the Android app, and a test.
 * @module @nyx-os/web/push-routes
 */

import type { IncomingMessage } from 'node:http'
import { openSseStream, type CredentialsVault, type Disposer, type NyxHttpServer, type NyxKernel } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { keepStreamAlive } from './run-routes.ts'
import { isPushEndpoint, type WebPushHub } from './web-push.ts'

const MOST_BYTES = 16_384

export function registerPushRoutes(kernel: NyxKernel, http: NyxHttpServer, hub: WebPushHub): Disposer[] {
  const vault = (): CredentialsVault | undefined => kernel.get<CredentialsVault>('vault')

  const auth = (): { isSetUp: boolean, isCurrent(principal: { id: string, name: string }): boolean } | undefined => kernel.get('auth')
  const device = (req: IncomingMessage): string | undefined => auth()?.isSetUp ? http.principalOf(req)?.id : undefined
  hub.bindDevices(id => {
    const owner = auth()
    return owner?.isSetUp ? id !== undefined && owner.isCurrent({ id, name: '' }) : id === undefined
  })
  const remove = (req: IncomingMessage, endpoint: string): object => ({
    removed: endpoint !== '' && hub.unsubscribe(endpoint, vault(), device(req)), ...hub.status(vault()),
  })

  return [
    kernel.on('auth:device-removed', () => { hub.prune(vault()) }),
    http.register({
      kind: 'exact', method: 'GET', path: '/api/push/vapid-public-key', auth: 'required',
      handler: async (_req, res) => { await sendJson(res, () => hub.status(vault())) },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/push/subscribe', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => {
          const body = await readJson(req, MOST_BYTES)
          const endpoint = text(body.endpoint)
          const keys = (body.keys ?? {}) as JsonBody
          const [p256dh, auth] = [text(keys.p256dh), text(keys.auth)]
          if (!isPushEndpoint(endpoint) || p256dh === '' || auth === '') throw new RequestError('This device sent no address for alerts.')
          const deviceId = device(req)
          try {
            hub.subscribe({ endpoint, keys: { p256dh, auth }, ...(deviceId === undefined ? {} : { deviceId }) }, vault())
          } catch {
            throw new RequestError('Could not register alerts for this device.', 409)
          }
          return hub.status(vault())
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/push/status', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => ({ active: hub.hasSubscription(text((await readJson(req, MOST_BYTES)).endpoint), vault(), device(req)) }))
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/push/unsubscribe', auth: 'required',
      handler: async (req, res) => {
        await sendJson(res, async () => remove(req, text((await readJson(req, MOST_BYTES)).endpoint)))
      },
    }),
    // Compatibility with 4.1 clients. Current clients keep endpoints out of URLs.
    http.register({
      kind: 'exact', method: 'DELETE', path: '/api/push/subscribe', auth: 'required',
      handler: async (req, res, url) => {
        await sendJson(res, () => remove(req, url.searchParams.get('endpoint') ?? ''))
      },
    }),
    // The Android app has no push service behind it. It keeps this line open and shows the alerts itself.
    // Removing the device cuts the line, as it does with every other one.
    http.register({
      kind: 'exact', method: 'GET', path: '/api/push/stream', auth: 'required',
      handler: (req, res) => {
        const seen = String(req.headers['last-event-id'] ?? '')
        const sse = openSseStream(res)
        // Each sign of life wakes the phone's radio, so there are few.
        keepStreamAlive(res, sse, 120_000, false)
        const close = hub.openAppLine(/^\d{1,16}$/.test(seen) ? Number(seen) : undefined, (alert) => { sse.send(alert.event, alert.data, alert.id) })
        sse.send('ready', {}, hub.lastAlertId)
        res.on('close', () => {
          close()
          sse.close()
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'POST', path: '/api/push/test', auth: 'required',
      handler: async (_req, res) => {
        await sendJson(res, () => hub.broadcast({ title: 'Alerts are on', body: 'This is how Nyx reaches you when something needs your yes.', tag: 'nyx-test' }, vault()))
      },
    }),
  ]
}
