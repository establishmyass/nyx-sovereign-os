/**
 * A small QR code encoder (ISO 18004: byte mode, error correction level M, versions 1 to 10),
 * so that no outside service or library ever sees the authenticator key.
 * @module @nyx-os/auth/qr
 */

/** Per version: error correction bytes in each block, and the number of blocks. */
const LEVEL_M: readonly (readonly [number, number])[] = [
  [10, 1], [16, 1], [26, 1], [18, 2], [24, 2], [16, 4], [18, 4], [22, 4], [22, 5], [26, 5],
]

function rawModules(version: number): number {
  let bits = (16 * version + 128) * version + 64
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2
    bits -= (25 * align - 10) * align - 55
    if (version >= 7) bits -= 36
  }
  return bits
}

function multiply(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}

function errorCorrection(data: readonly number[], length: number): number[] {
  const divisor = Array.from({ length }, () => 0)
  divisor[length - 1] = 1
  let root = 1
  for (let i = 0; i < length; i += 1) {
    for (let j = 0; j < length; j += 1) {
      divisor[j] = multiply(divisor[j] ?? 0, root) ^ (divisor[j + 1] ?? 0)
    }
    root = multiply(root, 2)
  }
  const rest = Array.from({ length }, () => 0)
  for (const byte of data) {
    const factor = byte ^ (rest.shift() ?? 0)
    rest.push(0)
    for (let i = 0; i < length; i += 1) rest[i] = (rest[i] ?? 0) ^ multiply(divisor[i] ?? 0, factor)
  }
  return rest
}

function alignmentPositions(version: number, size: number): number[] {
  if (version === 1) return []
  const count = Math.floor(version / 7) + 2
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2
  const out = [6]
  for (let at = size - 7; out.length < count; at -= step) out.splice(1, 0, at)
  return out
}

function mask(id: number, x: number, y: number): boolean {
  switch (id) {
    case 0: return (x + y) % 2 === 0
    case 1: return y % 2 === 0
    case 2: return x % 3 === 0
    case 3: return (x + y) % 3 === 0
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0
    case 5: return (x * y) % 2 + (x * y) % 3 === 0
    case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0
    default: return ((x + y) % 2 + (x * y) % 3) % 2 === 0
  }
}

/** Encode text as a square of dark (true) and light (false) modules. */
export function encodeQr(text: string): boolean[][] {
  const bytes = [...Buffer.from(text, 'utf8')]
  const version = LEVEL_M.findIndex(([ecc, blocks], index) => {
    const capacity = Math.floor(rawModules(index + 1) / 8) - ecc * blocks
    return 4 + (index + 1 < 10 ? 8 : 16) + bytes.length * 8 <= capacity * 8
  }) + 1
  const spec = LEVEL_M[version - 1]
  if (spec === undefined) throw new Error('The text is too long for a QR code.')
  const [eccLength, blockCount] = spec

  const bits: number[] = []
  const push = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1)
  }
  push(4, 4)
  push(bytes.length, version < 10 ? 8 : 16)
  for (const byte of bytes) push(byte, 8)
  const total = Math.floor(rawModules(version) / 8)
  const capacityBits = (total - eccLength * blockCount) * 8
  push(0, Math.min(4, capacityBits - bits.length))
  push(0, (8 - bits.length % 8) % 8)
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) push(pad, 8)
  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) data.push(Number.parseInt(bits.slice(i, i + 8).join(''), 2))

  const shortBlocks = blockCount - total % blockCount
  const shortLength = Math.floor(total / blockCount) - eccLength
  const blocks: { data: number[], ecc: number[] }[] = []
  for (let i = 0, at = 0; i < blockCount; i += 1) {
    const length = shortLength + (i < shortBlocks ? 0 : 1)
    const part = data.slice(at, at + length)
    at += length
    blocks.push({ data: part, ecc: errorCorrection(part, eccLength) })
  }
  const codewords: number[] = []
  for (let i = 0; i <= shortLength; i += 1) {
    for (const block of blocks) {
      const byte = block.data[i]
      if (byte !== undefined) codewords.push(byte)
    }
  }
  for (let i = 0; i < eccLength; i += 1) for (const block of blocks) codewords.push(block.ecc[i] ?? 0)

  const size = version * 4 + 17
  const dark = Array.from({ length: size }, () => Array.from({ length: size }, () => false))
  const fixed = Array.from({ length: size }, () => Array.from({ length: size }, () => false))
  const set = (x: number, y: number, value: boolean): void => {
    const row = dark[y]
    const fixedRow = fixed[y]
    if (row === undefined || fixedRow === undefined || x < 0 || x >= size) return
    row[x] = value
    fixedRow[x] = true
  }

  for (let i = 0; i < size; i += 1) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy))
        set(cx + dx, cy + dy, ring !== 2 && ring !== 4)
      }
    }
  }
  const align = alignmentPositions(version, size)
  align.forEach((cx, i) => align.forEach((cy, j) => {
    const last = align.length - 1
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
    }
  }))
  if (version >= 7) {
    let rest = version
    for (let i = 0; i < 12; i += 1) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25)
    const info = version << 12 | rest
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + i % 3
      const b = Math.floor(i / 3)
      const value = ((info >>> i) & 1) === 1
      set(a, b, value)
      set(b, a, value)
    }
  }
  const drawFormat = (id: number): void => {
    // Level M is written as 00, so only the mask id is left.
    let rest = id
    for (let i = 0; i < 10; i += 1) rest = (rest << 1) ^ ((rest >>> 9) * 0x537)
    const info = (id << 10 | rest) ^ 0x5412
    const bit = (i: number): boolean => ((info >>> i) & 1) === 1
    for (let i = 0; i <= 5; i += 1) set(8, i, bit(i))
    set(8, 7, bit(6))
    set(8, 8, bit(7))
    set(7, 8, bit(8))
    for (let i = 9; i < 15; i += 1) set(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i += 1) set(size - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i += 1) set(8, size - 15 + i, bit(i))
    set(8, size - 8, true)
  }
  drawFormat(0)

  let index = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vertical = 0; vertical < size; vertical += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j
        const y = ((right + 1) & 2) === 0 ? size - 1 - vertical : vertical
        const row = dark[y]
        if (row === undefined || fixed[y]?.[x] === true || index >= codewords.length * 8) continue
        row[x] = (((codewords[index >>> 3] ?? 0) >>> (7 - (index & 7))) & 1) === 1
        index += 1
      }
    }
  }

  const applyMask = (id: number): void => {
    dark.forEach((row, y) => row.forEach((value, x) => {
      if (fixed[y]?.[x] !== true && mask(id, x, y)) row[x] = !value
    }))
  }
  let best = 0
  let lowest = Number.POSITIVE_INFINITY
  for (let id = 0; id < 8; id += 1) {
    applyMask(id)
    drawFormat(id)
    const score = penalty(dark)
    if (score < lowest) {
      lowest = score
      best = id
    }
    applyMask(id)
  }
  applyMask(best)
  drawFormat(best)
  return dark
}

/** How hard a pattern is to scan, by the four rules of the standard. */
function penalty(dark: readonly (readonly boolean[])[]): number {
  const size = dark.length
  let score = 0
  let count = 0
  const lines = [
    ...dark.map(row => row.map(value => value ? '1' : '0').join('')),
    ...dark.map((_, x) => dark.map(row => row[x] === true ? '1' : '0').join('')),
  ]
  for (const line of lines) {
    for (const run of line.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2
    for (let i = 0; i + 11 <= size; i += 1) {
      const part = line.slice(i, i + 11)
      if (part === '10111010000' || part === '00001011101') score += 40
    }
  }
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const value = dark[y]?.[x]
      if (value === true) count += 1
      if (x + 1 < size && y + 1 < size && value === dark[y]?.[x + 1] && value === dark[y + 1]?.[x] && value === dark[y + 1]?.[x + 1]) score += 3
    }
  }
  return score + Math.floor(Math.abs(count * 20 - size * size * 10) / (size * size)) * 10
}

/** Draw a QR code as an SVG with the quiet border that scanners need. */
export function qrSvg(text: string, label: string): string {
  const dark = encodeQr(text)
  const size = dark.length + 8
  const path = dark.flatMap((row, y) => row.flatMap((value, x) => value ? [`M${x + 4} ${y + 4}h1v1h-1z`] : [])).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" role="img" aria-label="${label}" shape-rendering="crispEdges">`
    + `<rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`
}

/** Draw a QR code in a terminal, two rows to a line. It brings its own colors, because most terminals are dark. */
export function qrText(text: string): string {
  const dark = encodeQr(text)
  const size = dark.length + 4
  const isDark = (x: number, y: number): boolean => dark[y - 2]?.[x - 2] === true
  const lines: string[] = []
  for (let y = 0; y < size; y += 2) {
    const line = Array.from({ length: size }, (_, x) => isDark(x, y) ? isDark(x, y + 1) ? '█' : '▀' : isDark(x, y + 1) ? '▄' : ' ').join('')
    lines.push(`\u001B[30;107m${line}\u001B[0m`)
  }
  return lines.join('\n')
}
