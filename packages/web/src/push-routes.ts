/**
 * Alerts for the owner's devices: turning them on and off, the open line of the Android app, and a test.
 * @module @nyx-os/web/push-routes
 */

import { openSseStream, type CredentialsVault, type Disposer, type NyxHttpServer, type NyxKernel } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { keepStreamAlive } from './run-routes.ts'
import { isPushEndpoint, type WebPushHub } from './web-push.ts'

const MOST_BYTES = 16_384

export function registerPushRoutes(kernel: NyxKernel, http: NyxHttpServer, hub: WebPushHub): Disposer[] {
  const vault = (): CredentialsVault | undefined => kernel.get<CredentialsVault>('vault')

  return [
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
          // The server's own token is no device, so its alerts don't end with one.
          const principalId = http.principalOf(req)?.id
          const deviceId = kernel.get<{ listDevices(): readonly { readonly id: string }[] }>('auth')?.listDevices().find(device => device.id === principalId)?.id
          hub.subscribe({ endpoint, keys: { p256dh, auth }, ...(deviceId === undefined ? {} : { deviceId }) }, vault())
          return hub.status(vault())
        })
      },
    }),
    http.register({
      kind: 'exact', method: 'DELETE', path: '/api/push/subscribe', auth: 'required',
      handler: async (_req, res, url) => {
        await sendJson(res, () => {
          const endpoint = url.searchParams.get('endpoint') ?? ''
          return { removed: endpoint !== '' && hub.unsubscribe(endpoint, vault()), ...hub.status(vault()) }
        })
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
        keepStreamAlive(res, sse, 120_000)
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
