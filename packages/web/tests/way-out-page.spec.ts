import { describe, expect, it } from 'vitest'
// The app's own file, as the browser gets it.
import { proxyFields, readRules, withoutProxy, writeRules } from '../app/js/way-out-rules.js'

const everything = [
  { from: ['app', 'owner'], to: ['203.0.113.0/24', 'odd.example'], via: 'stop' },
  { to: ['bank.example'], via: 'direct' },
  { to: ['preset:ai'], via: 'home' },
  { from: ['browser'], to: ['*'], via: 'home' },
  { from: ['workspace'], to: ['*'], via: 'stop' },
  { to: ['*'], via: 'direct' },
]

describe('proxy credentials', () => {
  const before = { name: 'office', kind: 'https', host: 'proxy.example', port: 8080, hasSignIn: true }
  const fields = (values: Record<string, string> = {}): FormData => {
    const form = new FormData()
    for (const [key, value] of Object.entries({ name: 'office', kind: 'https', host: 'proxy.example', port: '8080', ...values })) form.set(key, value)
    return form
  }

  it('preserves special characters and does not ask for a combined proxy URL', () => {
    const supplied = { host: '2001:db8::2', user: 'test@work', password: '  a:@#%/测试  ' }
    expect(proxyFields(fields(supplied))).toEqual({ name: 'office', kind: 'https', port: 8080, ...supplied })
    expect(proxyFields(fields(), before)).toEqual({ name: 'office', kind: 'https', host: 'proxy.example', port: 8080 })
  })

  it('never transfers saved credentials when the endpoint changes', () => {
    for (const values of [{ host: 'other.example' }, { port: '8081' }, { kind: 'http' }]) {
      expect(() => proxyFields(fields(values), before)).toThrow(/credentials/)
      expect(proxyFields(fields({ ...values, remove: 'on' }), before)).toMatchObject({ withoutSignIn: true })
    }
    expect(() => proxyFields(fields({ user: 'test', remove: 'on' }), before)).toThrow(/Clear/)
  })

  it('rejects combined, incomplete and ambiguous fields', () => {
    for (const host of ['http://proxy.test', 'user:password@proxy.test', 'proxy.test:80', '']) expect(() => proxyFields(fields({ host }))).toThrow()
    for (const port of ['0', '65536', '1e2', '22.1']) expect(() => proxyFields(fields({ port }))).toThrow()
    expect(() => proxyFields(fields({ password: 'hidden' }))).toThrow(/username/)
    expect(() => proxyFields(fields({ user: 'a:b' }))).toThrow(/colon/)
  })
})

describe('the rules for network routing', () => {
  it('reads what it wrote, and keeps a rule that it doesn\'t know in front', () => {
    expect(writeRules(readRules(everything))).toEqual(everything)
    expect(readRules(everything)).toMatchObject({ browser: 'home', programs: 'stop', ai: 'home', rest: 'direct', sites: [{ site: 'bank.example', via: 'direct' }], others: [everything[0]] })
  })

  it('sends the AI services their way from everywhere, as the page says', () => {
    const rules = writeRules({ sites: [], browser: 'direct', programs: 'direct', ai: 'home', rest: 'direct', others: [] })
    expect(rules.findIndex(rule => rule.via === 'home')).toBe(0)
  })

  it('leaves out what goes like all the rest, and never invents a way for that', () => {
    expect(writeRules(readRules([{ to: ['*'], via: 'direct' }]))).toEqual([{ to: ['*'], via: 'direct' }])
    // Without a rule for the rest nothing goes out, and the page doesn't open that by itself.
    expect(readRules([]).rest).toBe('stop')
  })

  it('keeps closed what went through a proxy that is removed', () => {
    const rules = writeRules(withoutProxy(readRules(everything), 'home'))
    expect(rules.filter(rule => rule.via === 'home')).toEqual([])
    expect(rules).toContainEqual({ from: ['browser'], to: ['*'], via: 'stop' })
    expect(rules).toContainEqual({ to: ['preset:ai'], via: 'stop' })
    expect(rules).toContainEqual({ to: ['bank.example'], via: 'direct' })
  })
})
