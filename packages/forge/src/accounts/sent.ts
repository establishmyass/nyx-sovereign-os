/** Private comparison data. Persist only inside the authenticated delivery record. */
import { createHash, createHmac } from 'node:crypto'
import type { MailPlace } from '@nyx-os/slots'

export type SentCheckProvider = 'gmail' | 'outlook' | 'yahoo' | 'agentmail'

export interface SentEvidence {
  /** Per-attempt credential binding. Keep it sealed and erase it on confirmation. */
  readonly accountId: string
  readonly messageId: string
  readonly sha256: string
}

type Sender = MailPlace & { readonly id: string, readonly user: string, readonly isHers?: boolean, readonly microsoftClient?: string }

interface ProviderRule {
  readonly domains: readonly string[]
  readonly addressPattern: RegExp
  readonly smtp: { readonly host: string, readonly port: number, readonly security: 'tls' | 'starttls' }
  readonly imap: { readonly host: string, readonly port: number, readonly security: 'tls' | 'starttls' }
  readonly microsoftOAuth: boolean
  readonly singleReceived: boolean
  readonly received: RegExp
  readonly extraHeaders: RegExp
}

const PROVIDER_RULES: Record<SentCheckProvider, ProviderRule> = {
  gmail: {
    domains: ['gmail.com', 'googlemail.com'],
    addressPattern: /^[a-z0-9.]+@(?:gmail|googlemail)\.com$/i,
    smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls' },
    imap: { host: 'imap.gmail.com', port: 993, security: 'tls' },
    microsoftOAuth: false,
    singleReceived: true,
    received: /^from .+ by smtp\.gmail\.com with ESMTPSA /i,
    extraHeaders: /^(?:x-google-smtp-source|x-received|x-gm-message-state|dkim-signature|x-google-dkim-signature)$/,
  },
  outlook: {
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'],
    addressPattern: /^[a-z0-9._+-]+@(?:outlook|hotmail|live|msn)\.com$/i,
    smtp: { host: 'smtp-mail.outlook.com', port: 587, security: 'starttls' },
    imap: { host: 'outlook.office365.com', port: 993, security: 'tls' },
    microsoftOAuth: true,
    singleReceived: false,
    received: /\b(?:outlook\.com|protection\.outlook\.com|office365\.com)\b/i,
    extraHeaders: /^(?:x-ms-[a-z0-9-]+|x-originating-ip|x-forefront-[a-z0-9-]+|x-microsoft-antispam[a-z0-9-]*|x-exchange-[a-z0-9-]+|dkim-signature|arc-[a-z0-9-]+|authentication-results|thread-topic|thread-index|accept-language|content-language|x-tnef-correlator)$/,
  },
  yahoo: {
    domains: ['yahoo.com', 'ymail.com', 'aol.com'],
    addressPattern: /^[a-z0-9._+-]+@(?:yahoo|ymail|aol)\.com$/i,
    smtp: { host: 'smtp.mail.yahoo.com', port: 465, security: 'tls' },
    imap: { host: 'imap.mail.yahoo.com', port: 993, security: 'tls' },
    microsoftOAuth: false,
    singleReceived: false,
    received: /\b(?:smtp\.mail\.yahoo\.com|yahoo\.com|yahoodns\.net)\b/i,
    extraHeaders: /^(?:x-ymail-[a-z0-9-]+|x-yahoo-[a-z0-9-]+|x-rocket-[a-z0-9-]+|dkim-signature|domainkey-signature|x-mailer)$/,
  },
  agentmail: {
    domains: ['agentmail.to'],
    addressPattern: /^[a-z0-9._+-]+@agentmail\.to$/i,
    smtp: { host: 'smtp.agentmail.to', port: 465, security: 'tls' },
    imap: { host: 'imap.agentmail.to', port: 993, security: 'tls' },
    microsoftOAuth: false,
    singleReceived: false,
    received: /\b(?:agentmail\.to|amazonaws\.com)\b/i,
    extraHeaders: /^(?:x-agentmail-[a-z0-9-]+|dkim-signature|x-ses-[a-z0-9-]+|feedback-id)$/,
  },
}

const UUID_CLIENT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Identify whether an account uses one of the pinned server-managed Sent providers.
 * Generic/custom SMTP accounts never qualify and remain on manual verification. */
export function sentCheckProvider(account: Sender): SentCheckProvider | undefined {
  if (!(account.provider in PROVIDER_RULES)) return undefined
  const provider = account.provider as SentCheckProvider
  const rule = PROVIDER_RULES[provider]
  const oauthOk = rule.microsoftOAuth
    ? typeof account.microsoftClient === 'string' && UUID_CLIENT.test(account.microsoftClient)
    : account.microsoftClient === undefined
  const ok = oauthOk && account.user === account.address &&
    /^[0-9a-f]{8}$/.test(account.id) && rule.addressPattern.test(account.address) &&
    account.smtp?.host === rule.smtp.host && account.smtp.port === rule.smtp.port && account.smtp.security === rule.smtp.security &&
    account.imap?.host === rule.imap.host && account.imap.port === rule.imap.port && account.imap.security === rule.imap.security
  return ok ? provider : undefined
}

/** Other providers and custom servers may use folders writable by the client for their copies.
 * Restrict the probe to pinned provider-managed Sent services, the same login, role and credential. */
export function supportsSentCheck(account: Sender): boolean {
  return sentCheckProvider(account) !== undefined
}

export function canCheckSent(account: Sender, messageId: string): boolean {
  const provider = sentCheckProvider(account)
  if (!provider) return false
  const domain = account.address.split('@')[1]?.toLowerCase()
  if (!domain || !PROVIDER_RULES[provider].domains.includes(domain)) return false
  const match = /^<[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}@([a-z0-9.-]+)>$/i.exec(messageId)
  return match?.[1]?.toLowerCase() === domain
}

export function senderTag(account: Sender, secret: string, messageId: string): string {
  if (account.provider === 'gmail') {
    return createHmac('sha256', secret).update(JSON.stringify(['nyx.gm.sent.v1', account.id, account.user, account.isHers === true, messageId])).digest('hex')
  }
  return createHmac('sha256', secret).update(JSON.stringify(['nyx.sent.v2', account.provider, account.id, account.user, account.microsoftClient ?? '', account.isHers === true, messageId])).digest('hex')
}

const fields = [
  'message-id', 'from', 'to', 'subject', 'date', 'mime-version', 'content-type',
  'cc', 'in-reply-to', 'references', 'content-transfer-encoding',
]

/** Compare the generated MIME, including the encoded body/attachments, without decoding or
 * interpreting text. Accept line-ending and header-order differences plus outbound transport
 * headers only. A forwarded, inbound, ambiguous, oversized or rewritten copy stays unknown. */
export function sentDigest(raw: Buffer, messageId: string, provider: SentCheckProvider = 'gmail'): string | undefined {
  const rule = PROVIDER_RULES[provider]
  if (raw.length > 512 * 1024) return
  const mail = raw.toString('latin1').replaceAll('\r\n', '\n')
  const end = mail.indexOf('\n\n')
  if (end <= 0 || end > 65536 || mail.includes('\r') || mail.includes('\0')) return
  const values = new Map<string, string>()
  let receivedCount = 0
  for (const line of mail.slice(0, end).replace(/\n(?=[ \t])/g, '').split('\n')) {
    const split = line.indexOf(':')
    const name = line.slice(0, split).toLowerCase()
    if (split < 1) return
    const value = line.slice(split + 1).replace(/^[ \t]*/, '')
    if (name === 'received') {
      receivedCount += 1
      if ((rule.singleReceived && receivedCount > 1) || receivedCount > 6) return
      if (!rule.received.test(value)) return
      continue
    }
    if (values.has(name)) return
    if (!fields.includes(name) && !rule.extraHeaders.test(name)) return
    values.set(name, value)
  }
  if (values.get('message-id') !== messageId || !fields.slice(0, 7).every(name => values.has(name))) return
  const body = mail.slice(end + 2).replace(/\n$/, '')
  if (!body) return
  return createHash('sha256').update(JSON.stringify(fields.map(name => values.get(name) ?? null))).update('\0').update(body, 'latin1').digest('hex')
}
