import { describe, expect, it } from 'vitest'
import { extractWhatsAppMessages, sendWhatsAppText, whoOnWhatsApp } from '../src/whatsapp.ts'

describe('WhatsApp Graph version', () => {
  it('uses a single version for the number, sending, and media metadata, with a pin for older setups', async () => {
    for (const graphVersion of [undefined, 'v22.0', 'v25.0']) {
      const paths: string[] = []
      const fetchFn: typeof fetch = async (url, init) => {
        const target = new URL(String(url))
        if (target.hostname === 'files.whatsapp.net') return new Response('picture')
        expect(target.origin).toBe('https://graph.facebook.com')
        paths.push(target.pathname)
        expect(init?.redirect).toBe('error')
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer standin')
        if (target.pathname.endsWith('/messages')) {
          expect(JSON.parse(String(init?.body))).toMatchObject({ messaging_product: 'whatsapp', to: '1234', text: { body: 'Hello' } })
          return Response.json({ messages: [{ id: '1' }] })
        }
        if (target.pathname.endsWith('/media')) return Response.json({ url: 'https://files.whatsapp.net/picture' })
        return Response.json({ display_phone_number: '1234' })
      }
      const way = { phoneNumberId: '45678', accessToken: 'standin', graphVersion, fetchFn }
      expect(await whoOnWhatsApp({ ...way, appSecret: 'standin' })).toBe('1234')
      expect((await sendWhatsAppText({ ...way, to: '1234', text: 'Hello' })).ok).toBe(true)
      const photo = { id: '1', from: '1234', type: 'image', image: { id: 'media' } }
      const [message] = extractWhatsAppMessages({ entry: [{ changes: [{ value: { messages: [photo] } }] }] }, way)
      expect(await message?.files[0]?.load()).toEqual(Buffer.from('picture'))
      expect(paths).toEqual(['45678', '45678/messages', 'media'].map(path => `/${graphVersion ?? 'v26.0'}/${path}`))
    }
  })

  it('rejects unrecognized versions before sending anything', async () => {
    const fetchFn = async (): Promise<Response> => { throw new Error('unexpected request') }
    await expect(whoOnWhatsApp({ phoneNumberId: '45678', appSecret: 'test', accessToken: 'standin', graphVersion: 'unknown', fetchFn })).rejects.toThrow('WHATSAPP_GRAPH_VERSION')
  })
})
