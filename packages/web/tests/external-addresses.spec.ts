import { createECDH, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { NyxKernel, type CredentialsVault } from '@nyx-os/kernel'
import { wayBackTo } from '../src/plugin-routes.ts'
import { isPushEndpoint, WebPushHub } from '../src/web-push.ts'

describe('addresses supplied by devices', () => {
  it('uses the configured public site or the actual loopback listener as the sign-in destination', () => {
    const kernel = new NyxKernel()
    kernel.provide('http', { port: 3080 })
    expect(wayBackTo(kernel, 'http://localhost:3080')).toBe('http://localhost:3080')
    for (const origin of ['http://localhost:8080', 'https://someone.example', 'http://name@localhost:3080', 'http://localhost:3080/other']) {
      expect(() => wayBackTo(kernel, origin)).toThrow('server address')
    }
    kernel.provide('vault', { resolve: () => 'https://nyx.example/' })
    expect(wayBackTo(kernel, 'https://someone.example')).toBe('https://nyx.example')
    expect(wayBackTo(kernel, 'http://localhost:3080')).toBe('https://nyx.example')
    expect(wayBackTo(kernel, '')).toBe('https://nyx.example')
  })

  it('binds subscriptions to one live device and never drops a replacement on a late push response', async () => {
    const hub = new WebPushHub()
    const ids = new Set(['phone', 'tablet'])
    hub.bindDevices(id => id !== undefined && ids.has(id))
    const keys = { p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') }
    const phone = { endpoint: 'https://push.example/phone', keys, deviceId: 'phone' }
    hub.subscribe(phone, undefined)
    hub.subscribe({ ...phone, endpoint: 'https://push.example/tablet', deviceId: 'tablet' }, undefined)
    expect(() => hub.subscribe({ ...phone, deviceId: 'tablet' }, undefined)).toThrow()
    expect(hub.unsubscribe(phone.endpoint, undefined, 'tablet')).toBe(false)
    const calls: string[] = []
    expect(await hub.broadcast({ title: 'Nyx', body: 'Update' }, undefined, async url => {
      calls.push(String(url))
      ids.delete('tablet')
      hub.subscribe(phone, undefined)
      return new Response(null, { status: 410 })
    })).toEqual({ sent: 0, failed: 0, pruned: 1 })
    expect(calls).toEqual([phone.endpoint])
    expect(hub.hasSubscription(phone.endpoint, undefined, 'phone')).toBe(true)
    ids.clear()
    hub.prune(undefined)
    expect(hub.status(undefined).subscriberCount).toBe(0)
  })

  it('checks both new and saved alert endpoints, and never follows a redirect', async () => {
    const hub = new WebPushHub()
    const keys = { p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') }
    const invalid = ['http://push.example', 'https://localhost/', 'https://[::1]/', 'https://127.0.0.1/', 'https://169.254.169.254/', 'https://box.internal/', 'https://user@push.example/']
    for (const endpoint of invalid) {
      expect(isPushEndpoint(endpoint)).toBe(false)
      expect(() => hub.subscribe({ endpoint, keys }, undefined)).toThrow('address')
    }
    const good = 'https://push.example/device'
    const saved = JSON.stringify([...invalid, good].map(endpoint => ({ endpoint, keys })))
    const vault = { resolve: (name: string) => name === 'WEB_PUSH_SUBSCRIPTIONS' ? saved : undefined, setSecret: () => {} } as unknown as CredentialsVault
    expect(hub.status(vault).subscriberCount).toBe(1)
    const calls: string[] = []
    const counts = await hub.broadcast({ title: 'Title', body: 'Body' }, vault, async (url, init) => {
      calls.push(String(url), String(init?.redirect))
      return Response.redirect('https://other.example/', 307)
    })
    expect(counts).toEqual({ sent: 0, failed: 1, pruned: 0 })
    expect(calls).toEqual([good, 'manual'])
  })
})
