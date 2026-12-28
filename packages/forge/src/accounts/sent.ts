/** Private comparison data. Persist only inside the authenticated delivery record. */
import { createHash, createHmac } from 'node:crypto'
import type { MailPlace } from '@nyx-os/slots'

export interface SentEvidence {
  /** Per-attempt credential binding. Keep it sealed and erase it on confirmation. */
  readonly accountId: string
  readonly messageId: string
  readonly sha256: string
}

type Sender = MailPlace & { readonly id: string, readonly user: string, readonly isHers?: boolean, readonly microsoftClient?: string }

/** Other providers and custom servers may use folders writable by the client for their copies.
 * Restrict the probe to Gmail's own paired services, the same login, role and credential. */
export function supportsSentCheck(account: Sender): boolean {
  return account.provider === 'gmail' && account.microsoftClient === undefined && account.user === account.address &&
    /^[0-9a-f]{8}$/.test(account.id) && /^[a-z0-9.]+@(?:gmail|googlemail)\.com$/i.test(account.address) &&
    account.smtp?.host === 'smtp.gmail.com' && account.smtp.port === 465 && account.smtp.security === 'tls' &&
    account.imap?.host === 'imap.gmail.com' && account.imap.port === 993 && account.imap.security === 'tls'
}

export function canCheckSent(account: Sender, messageId: string): boolean {
  return supportsSentCheck(account) && /^<[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}@(gmail|googlemail)\.com>$/i.test(messageId) &&
    messageId.endsWith(`@${account.address.split('@')[1]}>`)
}

export function senderTag(account: Sender, password: string, messageId: string): string {
  return createHmac('sha256', password).update(JSON.stringify(['nyx.gm.sent.v1', account.id, account.user, account.isHers === true, messageId])).digest('hex')
}

const fields = [
  'message-id', 'from', 'to', 'subject', 'date', 'mime-version', 'content-type',
  'cc', 'in-reply-to', 'references', 'content-transfer-encoding',
]

/** Compare the generated MIME, including the encoded body/attachments, without decoding or
 * interpreting text. Accept line-ending and header-order differences plus outbound transport
 * headers only. A forwarded, inbound, ambiguous, oversized or rewritten copy stays unknown. */
export function sentDigest(raw: Buffer, messageId: string): string | undefined {
  if (raw.length > 512 * 1024) return
  const mail = raw.toString('latin1').replaceAll('\r\n', '\n')
  const end = mail.indexOf('\n\n')
  if (end <= 0 || end > 65536 || mail.includes('\r') || mail.includes('\0')) return
  const values = new Map<string, string>()
  for (const line of mail.slice(0, end).replace(/\n(?=[ \t])/g, '').split('\n')) {
    const split = line.indexOf(':')
    const name = line.slice(0, split).toLowerCase()
    if (split < 1 || values.has(name)) return
    const value = line.slice(split + 1).replace(/^[ \t]*/, '')
    if (name === 'received') {
      if (!/^from .+ by smtp\.gmail\.com with ESMTPSA /i.test(value)) return
    } else if (!fields.includes(name) && !/^(?:x-google-smtp-source|x-received|x-gm-message-state|dkim-signature|x-google-dkim-signature)$/.test(name)) return
    values.set(name, value)
  }
  if (values.get('message-id') !== messageId || !fields.slice(0, 7).every(name => values.has(name))) return
  const body = mail.slice(end + 2).replace(/\n$/, '')
  if (!body) return
  return createHash('sha256').update(JSON.stringify(fields.map(name => values.get(name) ?? null))).update('\0').update(body, 'latin1').digest('hex')
}
