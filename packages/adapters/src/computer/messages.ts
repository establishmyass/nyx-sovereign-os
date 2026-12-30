/**
 * The server's side of what Nyx and a computer of the owner say to each other. It is written down, with examples, in
 * packages/slots/computer-protocol.json, and the tests of both sides read that file.
 * @module @nyx-os/adapters/computer/messages
 */

import type { ActResult, ComputerAct, Screen, ScreenThing } from '@nyx-os/slots'

export const PATH = '/nyx/computer'
export const PROTOCOL = 'nyx-computer.1'
export const LIMITS = { fromServerBytes: 262_144, fromComputerBytes: 12_582_912, perSecond: 60, answerMs: 60_000, beatMs: 15_000, silenceMs: 40_000, sessionMs: 3_600_000, things: 400, nameLetters: 300, valueLetters: 2000 } as const
/** Why the server closes a line. */
export const NEWER_LINE = 4000
export const REMOVED = 4001

export type Question =
  | { readonly do: 'developer', readonly request: Fields }
  | { readonly do: 'apps' }
  | { readonly do: 'open', readonly session: string, readonly apps: readonly string[], readonly forMs: number }
  | { readonly do: 'look', readonly session: string, readonly picture?: true, readonly whole?: true }
  | { readonly do: 'act', readonly session: string, readonly state: string, readonly act: ComputerAct }
  | { readonly do: 'give', readonly session: string, readonly to: 'her' | 'owner' }
  | { readonly do: 'close', readonly session: string }

export type FromComputer =
  | { readonly kind: 'answer', readonly id: number, readonly ok: Fields, readonly picture: Buffer | undefined }
  | { readonly kind: 'error', readonly id: number, readonly why: string }
  | { readonly kind: 'ready', readonly missing: string }
  | { readonly kind: 'hands', readonly session: string, readonly to: 'her' | 'owner' }
  | { readonly kind: 'over', readonly session: string, readonly why: 'stopped' | 'ended' }
  | { readonly kind: 'beat' }

export type Fields = Readonly<Record<string, unknown>>
const NONSENSE = 'The computer said something that makes no sense. Is the Nyx app there up to date?'
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)
const fields = (value: unknown): Fields => { if (!isFields(value)) throw new Error(NONSENSE); return value }
const line = (value: unknown, most: number): string => { if (typeof value !== 'string') throw new Error(NONSENSE); return value.slice(0, most) }

/** Read one message. What isn't in the protocol is an error, and then the line isn't worth keeping. */
export function readMessage(message: string | Buffer): FromComputer {
  let json = message.toString()
  let picture: Buffer | undefined
  if (typeof message !== 'string') {
    const length = message.length < 4 ? Infinity : message.readUInt32BE(0)
    if (length > message.length - 4) throw new Error(NONSENSE)
    json = message.toString('utf8', 4, 4 + length)
    picture = message.subarray(4 + length)
  }
  let said: Fields
  try { said = fields(JSON.parse(json)) } catch { throw new Error(NONSENSE) }
  const { id, ok, error, event, session, to, why, missing, beat } = said
  if (beat === true) return { kind: 'beat' }
  if (event === 'ready') return { kind: 'ready', missing: line(missing, 1000) }
  if (event === 'hands' && (to === 'her' || to === 'owner')) return { kind: 'hands', session: line(session, 100), to }
  if (event === 'over' && (why === 'stopped' || why === 'ended')) return { kind: 'over', session: line(session, 100), why }
  if (event !== undefined || !Number.isSafeInteger(id)) throw new Error(NONSENSE)
  if (typeof error === 'string') return { kind: 'error', id: Number(id), why: error.slice(0, 1000) }
  return { kind: 'answer', id: Number(id), ok: fields(ok), picture }
}

export function readApps({ apps }: Fields): string[] {
  if (!Array.isArray(apps)) throw new Error(NONSENSE)
  return apps.slice(0, 1000).map(app => line(app, 200))
}

function readThing(value: unknown): ScreenThing {
  const { id, kind, name, value: stands, takesSecret } = fields(value)
  if (typeof id !== 'string' || !/^[\w-]{1,40}$/.test(id)) throw new Error(NONSENSE)
  return {
    id, kind: line(kind, 40), name: line(name, LIMITS.nameLetters),
    // What stands in a field for a password never goes on from here, whatever the computer says.
    ...(takesSecret === true ? { takesSecret } : typeof stands === 'string' ? { value: stands.slice(0, LIMITS.valueLetters) } : {}),
  }
}

export function readScreen({ screen, picture, isPictureSame }: Fields, bytes: Buffer | undefined): Screen {
  const { state, app, title, things } = fields(screen)
  if (!Array.isArray(things)) throw new Error(NONSENSE)
  const about = picture === undefined ? undefined : fields(picture)
  if (about !== undefined && (about.mimeType !== 'image/png' || bytes === undefined || bytes.length === 0)) throw new Error(NONSENSE)
  return {
    state: line(state, 200), app: line(app, 200), title: line(title, LIMITS.nameLetters), things: things.slice(0, LIMITS.things).map(readThing),
    ...(about === undefined || bytes === undefined ? {} : { picture: { mimeType: 'image/png', bytes, ...(about.isPart === true ? { isPart: true } : {}) } }),
    ...(isPictureSame === true ? { isPictureSame } : {}),
  }
}

const RESULTS: readonly unknown[] = ['done', 'partly', 'unclear', 'nothing', 'refused'] satisfies ActResult[]
export function readResult({ result, note }: Fields): { result: ActResult, note?: string } {
  if (!RESULTS.includes(result)) throw new Error(NONSENSE)
  return { result: result as ActResult, ...(typeof note === 'string' && note !== '' ? { note: note.slice(0, 500) } : {}) }
}
