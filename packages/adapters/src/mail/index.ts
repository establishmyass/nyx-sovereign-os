/**
 * Mail over IMAP and SMTP, which nearly every provider speaks.
 * @module @nyx-os/adapters/mail
 */

import { NotSentError, type MailPlace, type MailWay, type ServerAddress } from '@nyx-os/slots'
import { Imap } from './imap.ts'
import { sendMail, testSmtp } from './smtp.ts'

export { Imap, decodeFolder } from './imap.ts'

const need = (server: ServerAddress | undefined, why: string): ServerAddress => {
  if (server === undefined) throw new NotSentError(why)
  return server
}
const sends = ({ smtp }: MailPlace): ServerAddress => need(smtp, 'This account can\'t send mail.')

export const imapWay: MailWay = {
  id: 'imap',
  name: 'IMAP and SMTP',
  serves: ({ imap }) => imap !== undefined,
  open: async ({ imap }, who) => Imap.open(need(imap, 'This account has no mail.'), who),
  tryToSend: async (place, who) => testSmtp(sends(place), who),
  send: async (place, who, mail) => sendMail(sends(place), who, mail),
  sentOriginal: async (place, who, messageId, signal, mayLook) =>
    Imap.sentOriginal(need(place.imap, 'This account has no mail.'), who, messageId, { signal, mayLook }, place.provider),
}
