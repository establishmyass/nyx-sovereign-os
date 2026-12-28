/**
 * The slot for ways to mail. IMAP with SMTP is one of them, and the interface of a single provider can be another. What
 * an account is, whose it is, and what needs a yes stays with Nyx: a way only opens mailboxes and hands mails over.
 * @module @nyx-os/slots/mail
 */

import type { SlotMaker } from '@nyx-os/kernel'

export const MAIL_SLOT = 'mail-ways'

export interface ServerAddress {
  readonly host: string
  readonly port: number
  /** `tls` from the first byte, or `starttls`: the same after a first question. `none` works only on this computer. */
  readonly security: 'tls' | 'starttls' | 'none'
}

/** How to prove who the owner is: an app password, or a token from a provider's own sign-in. */
export interface MailSignIn {
  readonly user: string
  readonly password?: string
  readonly token?: string
}

export interface MailPlace {
  readonly provider: string
  readonly address: string
  readonly imap?: ServerAddress
  readonly smtp?: ServerAddress
}

export interface MailboxFolder {
  readonly name: string
  /** What it is for: `sent`, `trash`, `archive`, `junk`, `drafts`, `all` or an empty string. */
  readonly use: string
}

export interface FetchedMail {
  /** Newer mails have higher numbers. */
  readonly uid: number
  readonly flags: readonly string[]
  readonly receivedAt: number | undefined
  readonly size: number
  /** The mail as it came, headers included. */
  readonly content: Buffer
}

export interface MailSearch {
  readonly words?: string
  readonly from?: string
  readonly to?: string
  readonly subject?: string
  readonly unread?: boolean
  readonly since?: Date
  readonly before?: Date
  readonly afterUid?: number
}

export type MailFlag = '\\Seen' | '\\Flagged' | '\\Deleted'

/** An open mailbox. */
export interface MailSession {
  /** Higher than the number of every mail in the open folder. */
  readonly uidNext: number
  /** Changes when all numbers do. */
  readonly uidValidity: number
  folders(): Promise<MailboxFolder[]>
  select(folder: string, canChange?: boolean): Promise<void>
  /** Numbers of the mails that fit, newest first. */
  search(what: MailSearch): Promise<number[]>
  /** `limit` reads only the start of each mail. Reading doesn't mark a mail as read. */
  fetch(uids: readonly number[], limit?: number): Promise<FetchedMail[]>
  mark(uids: readonly number[], flag: MailFlag, isOn: boolean): Promise<void>
  move(uids: readonly number[], folder: string): Promise<void>
  append(folder: string, raw: Buffer): Promise<void>
  close(): Promise<void>
}

export interface OutgoingMail {
  readonly from: string
  readonly to: readonly string[]
  readonly raw: Buffer
  /** Native SMTP only. Synchronously record the start before DNS, TCP or sign-in. */
  readonly onConnectStart?: () => void
  /** Native SMTP only. Synchronously record the envelope after every RCPT succeeded, before issuing DATA. */
  readonly onEnvelopeReady?: () => void
  /** Native SMTP only. Synchronously claim the send after 354, before writing any body bytes. Failure forbids retry. */
  readonly beforeData?: () => void
  /** Trusted transport hook immediately after final acceptance, before logout or filing a copy. */
  readonly onAccepted?: () => void
}

export interface MailWay extends SlotMaker {
  serves(place: MailPlace): boolean
  open(place: MailPlace, who: MailSignIn): Promise<MailSession>
  /** Whether it would take a mail, without sending one. */
  tryToSend(place: MailPlace, who: MailSignIn): Promise<void>
  /**
   * Hand a mail over. It fails with a `NotSentError` only when it is sure that nothing went out, for example because the
   * provider said no. After any other error the owner hears that it may be out, and it isn't sent again by itself.
   */
  send(place: MailPlace, who: MailSignIn, mail: OutgoingMail): Promise<void>
  /** Only the provider's own uniquely identified Sent copy, for local byte comparison after a lost SMTP reply. */
  sentOriginal?(place: MailPlace, who: MailSignIn, messageId: string, signal: AbortSignal, mayLook: () => boolean): Promise<Buffer | 'pending' | undefined>
}

/** The mail surely didn't go out, so it can be tried again. */
export class NotSentError extends Error {
  readonly sent = 'no'
  constructor(message: string) {
    super(message)
    this.name = 'NotSentError'
  }
}

/** The connection broke at the one moment when nobody can tell whether the mail went out. */
export class MaybeSentError extends Error {
  readonly sent = 'maybe'
  constructor(host: string) {
    super(`The connection to ${host} broke at the very end. The mail may or may not have gone out, so look under Sent first.`)
    this.name = 'MaybeSentError'
  }
}

/** Whether a mail went out after all, going by the error. A way that says nothing about it may have sent it. */
export const wasSent = (error: unknown): 'no' | 'maybe' => (error as { readonly sent?: unknown } | undefined)?.sent === 'no' ? 'no' : 'maybe'

export const isThisComputer = (host: string): boolean => /^(?:localhost|127(?:\.\d+){3}|::1)$/.test(host)
