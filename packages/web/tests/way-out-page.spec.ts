import { describe, expect, it } from 'vitest'
// The app's own file, as the browser gets it.
import { readRules, withoutProxy, writeRules } from '../app/js/way-out-rules.js'

const everything = [
  { from: ['app', 'owner'], to: ['203.0.113.0/24', 'odd.example'], via: 'stop' },
  { to: ['bank.example'], via: 'direct' },
  { to: ['preset:ai'], via: 'home' },
  { from: ['browser'], to: ['*'], via: 'home' },
  { from: ['workspace'], to: ['*'], via: 'stop' },
  { to: ['*'], via: 'direct' },
]

describe('the rules on the page for her way out', () => {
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
