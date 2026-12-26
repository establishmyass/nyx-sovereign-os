/**
 * The frames of Feishu's long connection. They are protobuf (pbbp2.Frame in Feishu's own clients), written by hand here,
 * because nine fields need no package.
 * @module @nyx-os/channels/feishu-frames
 */

export interface FeishuFrame {
  readonly seqId: bigint
  readonly logId: bigint
  readonly service: number
  /** 0 is about the connection itself, 1 brings an event. */
  readonly method: number
  readonly headers: Readonly<Record<string, string>>
  readonly payloadEncoding?: string
  readonly payloadType?: string
  readonly payload?: Buffer
  readonly logIdNew?: string
}

const varint = (value: bigint): Buffer => {
  const bytes: number[] = []
  let rest = BigInt.asUintN(64, value)
  do {
    const low = Number(rest & 0x7fn)
    rest >>= 7n
    bytes.push(rest === 0n ? low : low | 0x80)
  } while (rest !== 0n)
  return Buffer.from(bytes)
}
const number = (field: number, value: bigint): Buffer => Buffer.concat([varint(BigInt(field << 3)), varint(value)])
const bytes = (field: number, value: Buffer | string): Buffer => {
  const content = Buffer.from(value as string)
  return Buffer.concat([varint(BigInt(field << 3 | 2)), varint(BigInt(content.length)), content])
}

export function encodeFrame({ seqId, logId, service, method, headers, payloadEncoding, payloadType, payload, logIdNew }: FeishuFrame): Buffer {
  return Buffer.concat([
    number(1, seqId), number(2, logId), number(3, BigInt(service)), number(4, BigInt(method)),
    ...Object.entries(headers).map(([key, value]) => bytes(5, Buffer.concat([bytes(1, key), bytes(2, value)]))),
    ...(payloadEncoding === undefined ? [] : [bytes(6, payloadEncoding)]),
    ...(payloadType === undefined ? [] : [bytes(7, payloadType)]),
    ...(payload === undefined ? [] : [bytes(8, payload)]),
    ...(logIdNew === undefined ? [] : [bytes(9, logIdNew)]),
  ])
}

/** Every field of a message, in its order. A broken one throws. */
function* fieldsIn(data: Buffer): Generator<readonly [field: number, value: bigint | Buffer]> {
  let at = 0
  const read = (): bigint => {
    let value = 0n
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = data[at]
      if (byte === undefined) break
      at += 1
      value |= BigInt(byte & 0x7f) << shift
      if (byte < 0x80) return BigInt.asUintN(64, value)
    }
    throw new Error('The frame is broken.')
  }
  const take = (length: number): Buffer => {
    if (at + length > data.length) throw new Error('The frame is broken.')
    at += length
    return data.subarray(at - length, at)
  }
  while (at < data.length) {
    const tag = Number(read())
    const [field, kind] = [tag >>> 3, tag & 7]
    if (kind === 0) yield [field, read()]
    else if (kind === 2) yield [field, take(Number(read()))]
    // Fields that a newer version may bring are left out.
    else if (kind === 1 || kind === 5) take(kind === 1 ? 8 : 4)
    else throw new Error('The frame is broken.')
  }
}

export function decodeFrame(data: Buffer): FeishuFrame {
  const numbers = new Map<number, bigint>()
  const parts = new Map<number, Buffer>()
  const headers: Record<string, string> = {}
  for (const [field, value] of fieldsIn(data)) {
    if (typeof value === 'bigint') numbers.set(field, value)
    else if (field !== 5) parts.set(field, value)
    else {
      const pair = new Map(fieldsIn(value))
      headers[String(pair.get(1) ?? '')] = String(pair.get(2) ?? '')
    }
  }
  const word = (field: number): string | undefined => parts.get(field)?.toString('utf8')
  const [payloadEncoding, payloadType, payload, logIdNew] = [word(6), word(7), parts.get(8), word(9)]
  return {
    seqId: numbers.get(1) ?? 0n, logId: numbers.get(2) ?? 0n,
    service: Number(BigInt.asIntN(32, numbers.get(3) ?? 0n)), method: Number(BigInt.asIntN(32, numbers.get(4) ?? 0n)), headers,
    ...(payloadEncoding === undefined ? {} : { payloadEncoding }), ...(payloadType === undefined ? {} : { payloadType }),
    ...(payload === undefined ? {} : { payload }), ...(logIdNew === undefined ? {} : { logIdNew }),
  }
}
