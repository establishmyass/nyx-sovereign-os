/** Stands in for Twilio's REST interface, and signs what it sends as Twilio does. */

import { createHmac } from 'node:crypto'

export const TWILIO = { TWILIO_ACCOUNT_SID: `AC${'0a'.repeat(16)}`, TWILIO_AUTH_TOKEN: 'the-auth-token', TWILIO_FROM_NUMBER: '+15550100100' }

export function twilioStandin({ smsUrl = '' }: { readonly smsUrl?: string } = {}) {
  const sent: { readonly To: string, readonly From: string, readonly Body: string }[] = []
  const number = { sid: 'PN1', phone_number: TWILIO.TWILIO_FROM_NUMBER, sms_url: smsUrl, sms_application_sid: '', capabilities: { sms: true, voice: true } }
  const pictures = new Map<string, Buffer>()
  const fetchFn = (async (address: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(address))
    const known = `Basic ${Buffer.from(`${TWILIO.TWILIO_ACCOUNT_SID}:${TWILIO.TWILIO_AUTH_TOKEN}`).toString('base64')}`
    if (url.hostname !== 'api.twilio.com') return new Response('', { status: 500 })
    if (new Headers(init?.headers).get('authorization') !== known) return Response.json({ code: 20_003, message: 'Authenticate', status: 401 }, { status: 401 })
    const path = url.pathname.replace(`/2010-04-01/Accounts/${TWILIO.TWILIO_ACCOUNT_SID}/`, '')
    const fields = Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))) as Record<string, string>
    const picture = pictures.get(path)
    if (picture !== undefined) return new Response(new Uint8Array(picture))
    if (path === 'IncomingPhoneNumbers.json') return Response.json({ incoming_phone_numbers: url.searchParams.get('PhoneNumber') === number.phone_number ? [number] : [] })
    if (path === 'IncomingPhoneNumbers/PN1.json') { number.sms_url = fields.SmsUrl ?? ''; return Response.json(number) }
    if (path !== 'Messages.json') return Response.json({ code: 20_404, message: 'not found' }, { status: 404 })
    if (!/^\+\d{8,15}$/.test(fields.To ?? '')) return Response.json({ code: 21_211, message: `Invalid 'To' Phone Number: ${fields.To}` }, { status: 400 })
    if ((fields.Body ?? '').length > 1600) return Response.json({ code: 21_617, message: 'The concatenated message body exceeds the 1600 character limit' }, { status: 400 })
    sent.push({ To: fields.To ?? '', From: fields.From ?? '', Body: fields.Body ?? '' })
    return Response.json({ sid: `SM${sent.length}`, status: 'queued' }, { status: 201 })
  }) as typeof fetch
  let next = 1
  return {
    fetchFn, sent, number, pictures,
    /** A text to her number. `address` is where Twilio believes that she is. */
    async text(base: string, from: string, body: string, { address = 'https://luna.example/webhooks/sms', token = TWILIO.TWILIO_AUTH_TOKEN, id = `SMin${next++}`, media = [] }: { address?: string, token?: string, id?: string, media?: [string, string][] } = {}): Promise<Response> {
      const fields = new URLSearchParams({ ToCountry: 'US', MessageSid: id, From: from, To: TWILIO.TWILIO_FROM_NUMBER, Body: body, NumMedia: String(media.length), AccountSid: TWILIO.TWILIO_ACCOUNT_SID })
      for (const [at, [path, type]] of media.entries()) { fields.set(`MediaUrl${at}`, `https://api.twilio.com/2010-04-01/Accounts/${TWILIO.TWILIO_ACCOUNT_SID}/${path}`); fields.set(`MediaContentType${at}`, type) }
      const signed = address + [...fields.keys()].sort().map(name => name + (fields.get(name) ?? '')).join('')
      return fetch(`${base}/webhooks/sms`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': createHmac('sha1', token).update(signed).digest('base64') }, body: fields.toString() })
    },
  }
}
