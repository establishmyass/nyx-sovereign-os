import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { NyxHttpServer } from '../src/index.ts'

describe('whether her own page sent a request', () => {
  const isOwn = (headers: Record<string, string>, trustProxy = false): boolean => new NyxHttpServer({ trustProxy }).isSameOrigin({ headers } as unknown as IncomingMessage)
  const page = 'https://nyx.example'

  it('lets the owner in behind a proxy of theirs that ends https and says nothing about it', () => {
    expect(isOwn({ host: 'nyx.example', origin: page, 'sec-fetch-site': 'same-origin' })).toBe(true)
    // Many proxies give on the address where they reach her instead of the one that was asked.
    expect(isOwn({ host: '127.0.0.1:3080', origin: page, 'sec-fetch-site': 'same-origin' })).toBe(true)
    // An older browser says less.
    expect(isOwn({ host: 'nyx.example', origin: page })).toBe(true)
    expect(isOwn({ host: 'nyx.example', referer: `${page}/settings` })).toBe(true)
    expect(isOwn({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' })).toBe(true)
    expect(isOwn({ host: 'nyx.example', 'content-type': 'application/json; charset=utf-8' })).toBe(true)
    expect(isOwn({ host: 'nyx.example' })).toBe(false)
    expect(isOwn({ host: 'nyx.example', 'content-type': 'text/plain', cookie: 'nyx_session=test' })).toBe(false)
    expect(isOwn({ host: 'nyx.example', 'content-type': 'application/json', 'sec-fetch-site': 'none' })).toBe(false)
  })

  it('keeps every other website out, whatever stands beside it', () => {
    for (const site of ['cross-site', 'same-site', 'something new']) for (const origin of [page, 'https://evil.example']) expect(isOwn({ host: 'nyx.example', origin, 'sec-fetch-site': site }), `${site} ${origin}`).toBe(false)
    for (const origin of ['https://evil.example', 'https://nyx.example.evil.example', 'https://nyx.example:8443', 'null', 'file://nyx.example', '']) expect(isOwn({ host: 'nyx.example', origin }), origin).toBe(false)
    expect(isOwn({ host: 'nyx.example', referer: 'https://evil.example/nyx.example' })).toBe(false)
    expect(isOwn({ host: 'nyx.example', origin: 'https://evil.example', referer: `${page}/` })).toBe(false)
    // A page without https can be made up on the way. Her own has it, so this isn't hers.
    for (const isTrusted of [false, true]) expect(isOwn({ host: 'nyx.example', origin: 'http://nyx.example', 'x-forwarded-proto': 'https' }, isTrusted)).toBe(false)
  })
})
