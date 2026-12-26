import { AUTONOMY_PRESETS } from '@nyx-os/sentinel'
import { AVATAR_ACCESSORIES, AVATAR_COLORS, AVATAR_SHAPES } from '@nyx-os/memory'
import { describe, expect, it } from 'vitest'
// The app's own files, as the browser gets them.
import { COLORS, EXTRAS, SHAPES, drawFace } from '../app/js/face-drawing.js'
import { Hands, expressionFor, feel, feelingAt, idleBeat, whoseEnd } from '../app/js/face-mood.js'
import { t } from '../app/js/i18n.js'
import { MEANING } from '../app/js/presets.js'

/** How strong a color is, without its lightness: 0 is gray. */
function chroma(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  const [l, m, s] = [0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b, 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b, 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b].map(Math.cbrt) as [number, number, number]
  return Math.hypot(1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s)
}

describe('her face', () => {
  it('draws everything that can be saved, and a saved face stays what it is', () => {
    expect(Object.keys(SHAPES).sort()).toEqual([...AVATAR_SHAPES].sort())
    expect(Object.keys(COLORS).sort()).toEqual([...AVATAR_COLORS].sort())
    expect(Object.keys(EXTRAS).sort()).toEqual([...AVATAR_ACCESSORIES].sort())
    expect(new Set(Object.values(SHAPES).map(shape => shape.path)).size).toBe(12)
    expect(drawFace({ shape: 'neko', color: 'jade' })).toContain(SHAPES.neko!.path)
    expect(drawFace({ shape: 'constructor', color: '#ff0000', accessory: 'sword' })).toContain(SHAPES.circle!.path)
  })

  it('has quiet colors only', () => {
    const drawn = Object.keys(EXTRAS).map(accessory => drawFace({ accessory }, 48, 'excited', 'attention')).join('')
    const all = [...Object.values(COLORS).flatMap(({ name: _name, ...colors }) => Object.values(colors)), ...drawn.match(/#[\da-f]{6}/g) ?? []]
    for (const color of all) expect(chroma(color as string), color as string).toBeLessThan(0.13)
  })

  it('writes no word and no letter beside her', () => {
    for (const expression of ['sleepy', 'dizzy', 'happy', 'worried']) expect(drawFace({}, 48, expression)).not.toContain('<text')
  })

  it('changes with what she does, the hour and her mood', () => {
    expect(['thinking', 'working', 'attention', 'done', 'failed'].map(state => expressionFor(state, 3, 0))).toEqual(['curious', 'focused', 'surprised', 'happy', 'worried'])
    expect([2, 10, 21, 23].map(hour => expressionFor('idle', hour, 0))).toEqual(['sleepy', 'attentive', 'calm', 'sleepy'])
    expect(expressionFor('idle', 10, -1.5)).toBe('worried')
    const good = feel(feel(undefined, 2, 0), 2, 0)
    expect(feelingAt(good, 0)).toBe(3)
    expect(feelingAt(good, 3_600_000)).toBeCloseTo(1.5)
    expect(idleBeat(12, 3, 0)).not.toBe(idleBeat(12, -3, 0))
    expect(idleBeat(12, 0, 1)).toBeTypeOf('string')
  })
})

it('shows the end of whole work only, on the face of who did it', () => {
  const ends = [['app-1'], ['app-with-coach--abc'], ['tm:coach:12345678'], ['goal:g1:2'], ['app-1:sub:coach:12345678'], ['app-1:sub:12345678', 'run_1']].map(([sessionId = '', parentId = '']) => whoseEnd({ sessionId, parentId }))
  expect(ends).toEqual(['', 'coach', 'coach', '', undefined, undefined])
})

describe('a hand on her', () => {
  const poke = (hands: Hands, at: number): string | undefined => { hands.down(50, 50); return hands.up(at) }

  it('tells pokes, a double press and rapid pokes apart', () => {
    const hands = new Hands()
    expect([0, 200, 500, 800, 1100].map(at => poke(hands, at))).toEqual(['poke', 'jump', 'blush', 'blush', 'dizzy'])
    expect(poke(hands, 1300)).toBe('poke')
    // Two that are far apart are only two.
    expect([5000, 6000, 9000].map(at => poke(hands, at))).toEqual(['poke', 'poke', 'poke'])
  })

  it('is pressed flat for as long as the finger stays, and springs back', () => {
    const hands = new Hands()
    hands.down(50, 50)
    expect(hands.move(53, 51, 132, 100)).toBeUndefined()
    expect(hands.hold()).toBe('hold')
    expect(hands.up(900)).toBe('let-go')
    hands.down(50, 50)
    hands.hold()
    expect(hands.leave()).toBe('let-go')
    expect(hands.up(1000)).toBeUndefined()
  })

  it.each([['a mouse', false], ['a finger', true]])('is stroked by %s that rubs to and fro, and takes that for no poke', (_who, isDown) => {
    const hands = new Hands()
    if (isDown) hands.down(30, 50)
    const said = [30, 60, 90, 60, 30, 60, 90].map((x, i) => hands.move(x, 50, 132, i * 60))
    expect(said).toContain('pat')
    if (isDown) { expect(hands.hold()).toBeUndefined(); expect(hands.up(500)).toBeUndefined() }
  })

  it('isn\'t stroked by a pointer that only passes', () => {
    const hands = new Hands()
    expect([10, 40, 70, 100, 130].map((x, i) => hands.move(x, 50, 132, i * 30)).filter(Boolean)).toEqual([])
  })
})

it('says in plain words what each preset means, in both languages', () => {
  for (const { id, label } of AUTONOMY_PRESETS) {
    expect(MEANING[id]).toBeTypeOf('string')
    expect(t(MEANING[id]!, 'zh')).not.toBe(MEANING[id])
    expect(t(label, 'zh')).not.toBe(label)
  }
})
