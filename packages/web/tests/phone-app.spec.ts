import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
// The part of the phone's check that decides whether it may begin again.
import { endedByPlayServices } from '../../../apps/android/tests/play-services.mjs'

const read = (path: string): Buffer => readFileSync(new URL(`../../../${path}`, import.meta.url))
const res = (path: string): string => read(`apps/android/src/main/res/${path}`).toString('utf8')

/** The pixels of a PNG with 8 bits for each of red, green, blue and alpha. */
function pixels(png: Buffer): { width: number, colors: number[][] } {
  const width = png.readUInt32BE(16)
  expect([png[24], png[25]]).toEqual([8, 6])
  const parts: Buffer[] = []
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)))
  }
  const raw = inflateSync(Buffer.concat(parts))
  const row = width * 4
  let above = Buffer.alloc(row)
  const colors: number[][] = []
  for (let start = 0; start < raw.length; start += row + 1) {
    const line = Buffer.from(raw.subarray(start + 1, start + 1 + row))
    for (let i = 0; i < row; i += 1) {
      const left = i < 4 ? 0 : line[i - 4]!
      const up = above[i]!
      const corner = i < 4 ? 0 : above[i - 4]!
      const near = [left, up, corner].reduce((best, value) => Math.abs(left + up - corner - value) < Math.abs(left + up - corner - best) ? value : best)
      line[i] = line[i]! + [0, left, up, (left + up) >> 1, near][raw[start]!]!
    }
    for (let i = 0; i < row; i += 4) colors.push([...line.subarray(i, i + 4)])
    above = line
  }
  return { width, colors }
}

describe('her mark on a phone', () => {
  it('is the one from docs/pictures/nyx.svg on every drawing of the Android app', () => {
    const outline = /clipPath id="nyxClip">\s*<path d="([^"]+)"/.exec(read('docs/pictures/nyx.svg').toString('utf8'))?.[1] ?? 'none'
    for (const name of ['alert', 'face', 'icon_one_color']) expect(res(`drawable/${name}.xml`)).toContain(outline)
    // Android colors these itself, so the eyes have to be holes.
    for (const name of ['alert', 'icon_one_color']) expect(res(`drawable/${name}.xml`)).toMatch(/fillColor="#FFFFFF" android:fillType="evenOdd"/)
  })

  it('has one color and holes for the eyes on an alert of the web app', () => {
    const { width, colors } = pixels(read('packages/web/app/icons/badge-96.png'))
    expect([width, colors.length]).toEqual([96, 96 * 96])
    expect(new Set(colors.map(([red, green, blue]) => `${red},${green},${blue}`))).toEqual(new Set(['255,255,255']))
    const alpha = (x: number, y: number): number => colors[y * width + x]![3]!
    expect([alpha(1, 1), alpha(39, 48), alpha(59, 47), alpha(48, 70)]).toEqual([0, 0, 0, 255])
  })
})

describe('the Android app', () => {
  it('offers to talk from its icon, in English and Chinese', () => {
    expect(res('xml/shortcuts.xml')).toMatch(/shortcutId="talk"[\s\S]*?@string\/talk"[\s\S]*?android:name="open" android:value="\/\?call=1"/)
    expect(res('xml/shortcuts.xml')).not.toContain('shortcutId="new"')
    for (const folder of ['values', 'values-zh']) expect(res(`${folder}/strings.xml`)).toContain('<string name="talk">')
  })

  it('is tried once more only when Play Services took it down with them', () => {
    const app = 'os.nyx.android'
    const line = '12-26 10:00:01.000   500   600 I ActivityManager: Killing 4154:os.nyx.android/u0a174 (adj 0): depends on provider com.google.android.gms/.fonts.provider.FontsProvider in dying proc com.google.android.gms.persistent'
    expect(endedByPlayServices(`before\n${line}\nafter`, app)).toBe(line)
    expect(endedByPlayServices('ActivityManager: Killing 4154:os.nyx.android/u0a174 (adj 0): stop os.nyx.android', app)).toBeUndefined()
    expect(endedByPlayServices(line.replace('os.nyx.android', 'os.other'), app)).toBeUndefined()
    for (const crash of ['E AndroidRuntime: Process: os.nyx.android, PID: 4154', 'F DEBUG   : pid: 4154, tid: 4154, name: main  >>> os.nyx.android <<<', 'E ActivityManager: ANR in os.nyx.android (os.nyx.android/.MainActivity)']) {
      expect(endedByPlayServices(`${crash}\n${line}`, app)).toBeUndefined()
    }
    // The test program is another one, with a longer name.
    expect(endedByPlayServices(`E AndroidRuntime: Process: os.nyx.android.test, PID: 9\n${line}`, app)).toBe(line)
  })
})
