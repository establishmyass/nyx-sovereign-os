import { describe, expect, it } from 'vitest'
import { AbilityRegistry, SettingsStore, Slot, putFirst, readSlotOrder, type SlotMaker } from '../src/index.ts'

const maker = (id: string, more: Partial<SlotMaker> = {}): SlotMaker => ({ id, name: id.toUpperCase(), ...more })
const withKey = (id: string): SlotMaker => maker(id, { needs: { name: `${id.toUpperCase()}_KEY`, label: id } })

describe('a slot', () => {
  it('asks only makers that can work, in the owner\'s order, and the last resort always last', async () => {
    const settings = new SettingsStore()
    const secrets: Record<string, string> = { A_KEY: 'a', C_KEY: 'c' }
    const slot = new Slot({ id: 'x', secret: name => secrets[name], order: () => readSlotOrder(settings, 'x') }, [maker('last', { isLastResort: true }), withKey('a'), withKey('b'), withKey('c')])
    expect(slot.ready.map(({ id }) => id)).toEqual(['a', 'c', 'last'])
    putFirst(settings, 'x', 'c')
    putFirst(settings, 'x', 'last')
    expect(slot.ready.map(({ id }) => id)).toEqual(['c', 'a', 'last'])
    secrets.B_KEY = ' b '
    expect(slot.ready.map(item => slot.keyOf(item))).toEqual(['c', 'a', 'b', ''])
    expect(() => slot.fill(maker('a'))).toThrow(/already/)
  })

  it('goes on with the next one after a failure, and says why each one before it brought nothing', async () => {
    const slot = new Slot({ id: 'x', secret: () => undefined }, [maker('broken'), maker('slow'), maker('empty'), maker('good'), maker('never')])
    const asked: string[] = []
    const { maker: by, answer, problems } = await slot.firstOf(async ({ id }) => {
      asked.push(id)
      if (id === 'broken') throw new Error('It is broken.')
      if (id === 'slow') throw new DOMException('x', 'TimeoutError')
      return id === 'empty' ? undefined : 42
    })
    expect({ by: by?.id, answer, asked }).toEqual({ by: 'good', answer: 42, asked: ['broken', 'slow', 'empty', 'good'] })
    expect(problems).toEqual(['It is broken.', 'SLOW can\'t be reached from your server.', 'EMPTY found nothing.'])
  })

  it('stops when the owner stops it, and asks nobody else', async () => {
    const stop = new AbortController()
    const slot = new Slot({ id: 'x', secret: () => undefined }, [maker('a'), maker('b')])
    let asked = 0
    await expect(slot.firstOf(async () => { asked += 1; stop.abort(); throw new Error('Aborted') }, stop.signal)).rejects.toThrow('Aborted')
    expect(asked).toBe(1)
  })
})

describe('her abilities', () => {
  it('keeps the owner\'s switches, and a broken setting switches nothing off', () => {
    const settings = new SettingsStore()
    const abilities = new AbilityRegistry(settings)
    let isUsed = false
    abilities.add({ id: 'one', order: 2, name: 'One', about: '', tools: /^one_/ })
    const away = abilities.add({ id: 'two', order: 1, name: 'Two', about: '', tools: /^two_/, startsOff: true, isInUse: () => isUsed })
    expect(abilities.list().map(({ id }) => id)).toEqual(['two', 'one'])
    expect([abilities.isOn('one'), abilities.isOn('two'), abilities.isOn('unknown')]).toEqual([true, false, true])
    expect(abilities.offReason('two_x')).toMatch(/^"Two" is switched off\./)
    expect(abilities.offReason('three_x')).toBeUndefined()
    isUsed = true
    expect(abilities.isOn('two')).toBe(true)
    abilities.turn('two', false)
    expect(abilities.isOn('two')).toBe(false)
    settings.set('abilities', 'nonsense')
    expect(abilities.isOn('one')).toBe(true)
    settings.set('abilities', { one: 'no' })
    expect(abilities.isOn('one')).toBe(true)
    away()
    expect(abilities.list().map(({ id }) => id)).toEqual(['one'])
    expect(() => { abilities.turn('two', true) }).toThrow(/no ability/)
  })

  it('gives every key that some ability can use, once for each place', () => {
    const abilities = new AbilityRegistry()
    abilities.add({ id: 'a', order: 1, name: 'A', about: '', keys: [{ name: 'K1', label: 'One' }], slots: [new Slot({ id: 's', secret: () => undefined }, [withKey('x'), maker('free')])] })
    expect(abilities.keys().map(({ name }) => name)).toEqual(['K1', 'X_KEY'])
    expect(abilities.slot('s')?.makers).toHaveLength(2)
    expect(abilities.slot('none')).toBeUndefined()
  })
})
