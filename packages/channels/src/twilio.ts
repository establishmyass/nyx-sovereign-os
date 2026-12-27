/**
 * Text messages through a number of the owner at Twilio. Each one costs money, so she writes only to people on the
 * owner's list. Codes come from numbers that nobody knows before, so what strangers send is kept for a week, unanswered.
 *
 * Anybody can send a text under any number, also under the owner's. So a text is never the owner's word: she answers
 * their number like in a room with others, without their memory, files, accounts and tools.
 * @module @nyx-os/channels/twilio
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { ChatProblem, fetchFile, kindOf, sessionIn, type ChatMessage } from './chat.ts'
import { sendPieces } from './pieces.ts'

const API = 'https://api.twilio.com/2010-04-01'
/** Twilio takes 1600 characters at once. More than two of these would be a bill, not an answer. */
const PIECE = 1500
const REST_IN_APP = '\n(The rest is in the app.)'

export interface TwilioWay {
  readonly sid: string
  readonly token: string
  /** Her number, with + and the country code. */
  readonly number: string
  readonly fetchFn: typeof fetch
}

/** Only digits, so that every way to write a number means the same one. */
export const digitsOf = (phone: string): string => phone.replace(/\D/g, '')
/** Short numbers have no country in front. */
const dial = (phone: string): string => digitsOf(phone).length >= 7 ? `+${digitsOf(phone)}` : digitsOf(phone)

/** Twilio signs the address that it was told and every field, in the order of their names. */
export function verifyTwilioSignature(token: string | undefined, address: string, fields: URLSearchParams, signature: string | undefined): boolean {
  if (!token || !signature) return false
  const names = [...new Set(fields.keys())].sort()
  const signed = address + names.flatMap(name => [...new Set(fields.getAll(name))].sort().map(value => name + value)).join('')
  const [expected, given] = [createHmac('sha1', token).update(signed).digest(), Buffer.from(signature, 'base64')]
  return expected.length === given.length && timingSafeEqual(expected, given)
}

export function readTwilioMessage(fields: URLSearchParams, way: TwilioWay): ChatMessage | undefined {
  const [from, messageId] = [fields.get('From') ?? '', fields.get('MessageSid') ?? '']
  if (from === '' || messageId === '') return undefined
  const count = Math.min(10, Number(fields.get('NumMedia') ?? 0) || 0)
  return {
    // A sender may be a name instead of a number. Nobody can answer one, and it is never on the list.
    channel: 'sms', messageId, sessionId: sessionIn('sms', digitsOf(from), false), senderIds: [/[a-z]/i.test(from) ? from : digitsOf(from)], senderName: from, isPrivate: false,
    text: (fields.get('Body') ?? '').trim(),
    files: Array.from({ length: count }, (_, at) => {
      const mimeType = fields.get(`MediaContentType${at}`) ?? 'application/octet-stream'
      return { kind: kindOf(mimeType), mimeType, load: () => fetchFile(fields.get(`MediaUrl${at}`) ?? '', ['api.twilio.com'], { fetchFn: way.fetchFn, headers: signIn(way) }) }
    }),
  }
}

const signIn = ({ sid, token }: TwilioWay): Record<string, string> => ({ authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}` })

async function askTwilio(way: TwilioWay, path: string, fields?: Record<string, string>): Promise<{ readonly status: number, readonly body: Record<string, unknown> }> {
  const res = await way.fetchFn(`${API}/Accounts/${encodeURIComponent(way.sid)}/${path}`, {
    headers: { ...signIn(way), ...(fields === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }) },
    ...(fields === undefined ? {} : { method: 'POST', body: new URLSearchParams(fields).toString() }), signal: AbortSignal.timeout(15_000),
  })
  return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> }
}

export async function sendSms(way: TwilioWay, to: string, text: string): Promise<{ ok: boolean, status: number, error?: string }> {
  const short = text.length <= PIECE * 2 ? text : text.slice(0, PIECE * 2 - REST_IN_APP.length - 100).trimEnd() + REST_IN_APP
  return sendPieces<{ ok: boolean, status: number, error?: string }>(short, PIECE, sent => sent.ok, async (piece) => {
    const { status, body } = await askTwilio(way, 'Messages.json', { To: dial(to), From: way.number, Body: piece })
    return status < 300 ? { ok: true, status } : { ok: false, status, error: `Twilio said no: ${String(body.message ?? `HTTP ${status}`).slice(0, 200)}` }
  })
}

/**
 * Look whether the number is the owner's, and have Twilio bring its texts to her address.
 * An address that somebody else put there stays, because another program may live from it.
 */
export async function claimNumber(way: TwilioWay, address: string): Promise<string> {
  const { status, body } = await askTwilio(way, `IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(way.number)}`)
  if (status === 401 || status === 403 || status === 404) throw new ChatProblem('Twilio doesn\'t know this Account SID with this token. Copy both again from the first page of its console.', { isFinal: true })
  if (status >= 300) throw new ChatProblem(`Twilio answers with an error right now (${status}). Try again in a few minutes.`)
  const [found] = (body.incoming_phone_numbers ?? []) as { sid: string, sms_url?: string, sms_application_sid?: string, capabilities?: { sms?: boolean } }[]
  if (found === undefined) throw new ChatProblem('This number isn\'t in your account at Twilio. Write it with + and the country code.', { isFinal: true })
  if (found.capabilities?.sms === false) throw new ChatProblem('This number can\'t send or get texts. Take one with SMS at Twilio.', { isFinal: true })
  const before = found.sms_url ?? ''
  if (before === address) return way.number
  if (before !== '' && !before.startsWith('https://demo.twilio.com/') || (found.sms_application_sid ?? '') !== '') throw new ChatProblem('Another program gets the texts of this number already. Take that away at Twilio, under Messaging of the number, or take another number.', { isFinal: true })
  const set = await askTwilio(way, `IncomingPhoneNumbers/${encodeURIComponent(found.sid)}.json`, { SmsUrl: address, SmsMethod: 'POST' })
  if (set.status >= 300) throw new ChatProblem(`Twilio said no: ${String(set.body.message ?? `HTTP ${set.status}`).slice(0, 160)}`)
  return way.number
}
