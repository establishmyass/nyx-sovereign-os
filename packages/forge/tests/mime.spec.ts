import { describe, expect, it } from 'vitest'
import { buildMail, parseMail, parseRecipients, readAddresses } from '../src/accounts/mime.ts'

const mail = (lines: string[]): Buffer => Buffer.from(lines.join('\r\n'), 'latin1')

describe('mail messages', () => {
  it('reads old encodings, encoded names and nested parts', () => {
    const read = parseMail(mail([
      'From: =?iso-8859-1?Q?J=FCrgen_K=E4se?= <j@example.com>', 'To: "Doe, Jane" <jane@example.com>, team: a@example.com, b@example.com;', 'Subject: =?UTF-8?B?w4RwZmVs?= =?UTF-8?B?IHVuZCBCaXJuZW4=?=',
      'Date: Thu, 24 Dec 2026 09:00:00 -0600 (CST)', 'Content-Type: multipart/mixed; boundary="a b"', '', 'Preamble', '--a b', 'Content-Type: multipart/alternative; boundary=in', '',
      '--in', 'Content-Type: text/plain; charset=windows-1252', 'Content-Transfer-Encoding: quoted-printable', '', 'Gr=FC=DFe =80 5 and a long =', 'line', '--in', 'Content-Type: text/html', '', '<p>Hi</p>', '--in--',
      '--a b', 'Content-Type: application/pdf; name*0*=utf-8\'\'Pl%C3%A4ne%20; name*1*=2027.pdf', 'Content-Transfer-Encoding: base64', '', 'JVBERg==', '--a b--', 'Epilogue',
    ]))
    expect(read).toMatchObject({ subject: 'Äpfel und Birnen', from: [{ name: 'Jürgen Käse', address: 'j@example.com' }], text: 'Grüße € 5 and a long line', html: '<p>Hi</p>', date: Date.parse('2026-12-24T15:00:00Z') })
    expect(read.to.map(item => item.address)).toEqual(['jane@example.com', 'a@example.com', 'b@example.com'])
    expect(read.attachments).toMatchObject([{ filename: 'Pläne 2027.pdf', mimeType: 'application/pdf', size: 4 }])
  })

  it('survives a mail that is broken or cut off', () => {
    for (const lines of [[''], ['no header at all'], ['Content-Type: multipart/mixed; boundary=x', '', '--x', 'Content-Type: text/plain', '', 'half'], ['Content-Type: multipart/mixed', '', 'x']]) expect(() => parseMail(mail(lines))).not.toThrow()
    expect(parseMail(mail(['Content-Type: multipart/mixed; boundary=x', '', '--x', '', 'half a mail'])).text).toBe('half a mail')
  })

  it('writes what it can read again, and lets no text become a header', () => {
    const { raw, messageId } = buildMail({
      from: { name: 'Jo "J" Ng\r\nBcc: spy@evil.example', address: 'jo@example.com' }, to: [{ name: 'Mẹ', address: 'lan@example.com' }], bcc: [{ name: '', address: 'hidden@example.com' }],
      subject: 'Chúc mừng năm mới, cả nhà mình khỏe mạnh và bình an nhé\r\nX-Evil: 1', text: 'Dòng một\n.\nDòng ba', inReplyTo: '<1@x>', references: '<0@x>', attachments: [{ filename: 'ảnh (1).jpg', mimeType: 'image/jpeg', content: Buffer.from([1, 2, 3]) }],
    })
    const source = raw.toString('latin1')
    expect(source).not.toMatch(/^(?:Bcc|X-Evil):/m)
    expect(source).not.toContain('hidden@example.com')
    expect(Math.max(...source.split('\r\n').map(line => line.length))).toBeLessThan(100)
    const read = parseMail(raw)
    expect(read).toMatchObject({ messageId, references: '<0@x> <1@x>', subject: 'Chúc mừng năm mới, cả nhà mình khỏe mạnh và bình an nhé X-Evil: 1', to: [{ name: 'Mẹ', address: 'lan@example.com' }], text: 'Dòng một\n.\nDòng ba' })
    expect(read.attachments[0]).toMatchObject({ filename: 'ảnh (1).jpg', size: 3 })
  })

  it('takes only real addresses for a new mail', () => {
    expect(parseRecipients('Lan <lan@example.com>; "Doe, J" <j@example.com>')).toHaveLength(2)
    for (const bad of ['Lan', 'lan@localhost', 'a@b.co <c', 'x@y.z>RCPT TO:<q@q.q']) expect(() => parseRecipients(bad)).toThrow('no mail address')
    expect(readAddresses(undefined)).toEqual([])
  })
})
