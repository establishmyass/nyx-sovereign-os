/**
 * Outbound evidence for background work. Tool-call ids supplied by the model are not unique.
 * Only Nyx's persisted assistant row, the offset in it and its goal session identify a send.
 * @module @nyx-os/forge/delivery
 */

import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { atOnce, type CredentialsVault } from '@nyx-os/kernel'
import type { SentEvidence as MailEvidence } from './accounts/sent.ts'
import type { ConnectorExecContext } from './connectors.ts'

export interface DeliveryStep {
  readonly sessionId: string
  readonly callId: string
  readonly tool: string
}

interface MailProbe {
  readonly vault: CredentialsVault
  readonly verify: (data: MailEvidence, signal: AbortSignal, mayLook: () => boolean, onEmpty?: () => void) => Promise<boolean>
}

export type DeliveryProof = 'mail-accepted' | 'mail-sent-copy' | 'gmail-sent' | 'calendar-confirmed'
export interface DeliveryAttempt {
  /** A fresh, local identifier. Never derived from a goal, owner, draft or model argument. */
  readonly marker: string
  readonly bind: (token: string) => void
  readonly prepareMail: (evidence: MailEvidence) => void
  readonly checkSender?: (tag: (nonce: string) => string) => void
  /** Only the native SMTP transport calls these checkpoints, in order. */
  readonly onConnectStart?: () => void
  readonly onEnvelopeReady?: () => void
  readonly beforeData?: () => void
  /** A definite transport refusal ends the attempt without leaving a recoverable interruption. */
  readonly onNotSent?: () => void
  readonly record: (proof: DeliveryProof) => void
}

// Bind the sealed reference to this draft and to the durable tool invocation.
// A sent copy attests to submission, never to receipt by the addressee.
const mailPurpose = (step: DeliveryStep, draft: string, marker: string): string =>
  'delivery-mail:v1:' + JSON.stringify([step.sessionId, step.callId, step.tool, draft, marker])
const GMAIL = 'gmail:send_email'
const CALENDAR = 'google_calendar:create_event'
const SUPPORTED = new Set(['mail:send', GMAIL, CALENDAR])
const goalOf = (sessionId: string): string | undefined => /^goal:(goal_[\w-]+):turn:[1-9]\d*$/.exec(sessionId)?.[1]
const boundTo = (marker: string, token: string): string => createHash('sha256').update(marker).update(token).digest('hex')
const expected = (kind: string): DeliveryProof => kind === GMAIL ? 'gmail-sent' : kind === CALENDAR ? 'calendar-confirmed' : 'mail-accepted'
export const gmailId = (marker: string): string => `<${marker}@nyx.invalid>`

/** Values are compared within a goal only. No extra copy of the draft body or addresses. */
function intent(kind: string, payload: Record<string, unknown>): string {
  const fields = kind === GMAIL ? ['to', 'subject', 'body'] : kind === CALENDAR
    ? ['calendarId', 'summary', 'description', 'startIso', 'endIso']
    : ['from', 'to', 'cc', 'bcc', 'subject', 'text', 'files', 'inReplyTo', 'references']
  return createHash('sha256').update(JSON.stringify(fields.map(key => payload[key] ?? ''))).digest('hex')
}

interface Attempt {
  readonly kind: string
  readonly draft: string
  readonly marker: string
  readonly credential: string
  readonly proof: string
}

/** No provider-supplied free text is proof. A lookup can never issue the original operation. */
async function lookup(row: Attempt, calendar: string, ctx: ConnectorExecContext, signal: AbortSignal, mayLook: (kind: string) => boolean, onEmpty?: () => void): Promise<boolean> {
  if (!/^[0-9a-f]{32}$/.test(row.marker) || ![GMAIL, CALENDAR].includes(row.kind)) return false
  const tokenNow = (): string | undefined => (ctx.resolveSecret('GOOGLE_OAUTH_ACCESS_TOKEN') ??
    ctx.resolveSecret(row.kind === GMAIL ? 'GMAIL_ACCESS_TOKEN' : 'GCAL_ACCESS_TOKEN'))?.trim()
  const token = tokenNow()
  // Never refresh credentials, query a different account or turn an optional check into a sign-in.
  if (!token || boundTo(row.marker, token) !== row.credential) return false
  const read = async (url: string): Promise<Record<string, unknown>> => {
    signal.throwIfAborted()
    if (!mayLook(row.kind) || token !== tokenNow()) throw new Error('Changed permission')
    const result = await (ctx.fetchFn ?? fetch)(url, {
      method: 'GET', redirect: 'error', cache: 'no-store', signal,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    })
    if (result.status !== 200 || !result.body) throw new Error('No receipt')
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of result.body) {
      size += chunk.byteLength
      if (size > 16_384) throw new Error('Oversize receipt')
      chunks.push(chunk)
    }
    if (token !== tokenNow()) throw new Error('Changed connection')
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  }
  if (row.kind === CALENDAR) {
    if (calendar === '.' || calendar === '..' || !calendar) return false
    const event = await read(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendar)}/events/${row.marker}?fields=id,status`)
    return event.id === row.marker && event.status === 'confirmed'
  }
  const path = 'https://gmail.googleapis.com/gmail/v1/users/me/messages'
  const query = encodeURIComponent(`rfc822msgid:${row.marker}@nyx.invalid`)
  const hit = await read(`${path}?q=${query}&labelIds=SENT&maxResults=2&fields=messages(id),nextPageToken`)
  // With Google's partial response, absent repeated fields can also produce {}.
  // Empty is never proof, and errors, pagination and extra fields are not empty.
  if (hit && typeof hit === 'object' && !Array.isArray(hit) &&
    (Object.keys(hit).length === 0 || (Object.keys(hit).length === 1 && Array.isArray(hit.messages) && !hit.messages.length))) {
    if (!signal.aborted && token === tokenNow() && mayLook(row.kind)) onEmpty?.()
    return false
  }
  if (!Array.isArray(hit.messages) || hit.messages.length !== 1 || hit.nextPageToken !== undefined) return false
  const id = (hit.messages[0] as { id?: unknown }).id
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return false
  const mail = await read(`${path}/${id}?format=metadata&metadataHeaders=Message-ID&fields=id,labelIds,payload(headers)`)
  if (mail.id !== id || !Array.isArray(mail.labelIds) || !mail.labelIds.includes('SENT') || mail.labelIds.includes('DRAFT')) return false
  const headers = (mail.payload as { headers?: { name?: string, value?: string }[] }).headers
  return Array.isArray(headers) && headers.length === 1 && headers[0]?.name?.toLowerCase() === 'message-id' && headers[0]?.value === gmailId(row.marker)
}

export class DeliveryJournal {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS delivery_steps (
        session TEXT NOT NULL, call_id TEXT NOT NULL, tool TEXT NOT NULL, goal TEXT NOT NULL,
        draft TEXT NOT NULL, kind TEXT NOT NULL, intent TEXT NOT NULL,
        marker TEXT NOT NULL UNIQUE, credential TEXT NOT NULL DEFAULT '',
        proof TEXT NOT NULL DEFAULT '', observed_at INTEGER,
        PRIMARY KEY(session, call_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS delivery_by_goal ON delivery_steps(goal, kind, intent);
    `)
    if (!db.prepare('PRAGMA table_info(delivery_steps)').all().some(row => row.name === 'sender')) {
      db.exec("ALTER TABLE delivery_steps ADD COLUMN sender TEXT NOT NULL DEFAULT ''")
    }
    if (!db.prepare('PRAGMA table_info(delivery_steps)').all().some(row => row.name === 'envelope')) {
      // No old attempt is known to have stopped before the body.
      db.exec("ALTER TABLE delivery_steps ADD COLUMN envelope TEXT NOT NULL DEFAULT ''")
    }
  }

  /** Race the wire for the original envelope. Losing this race never authorizes a retry.
   * Only a stuck automatic draft retired by startup is eligible. The real permission to
   * dispatch is separate, scoped to one active goal turn and the identical arguments. */
  retireEnvelope(step: DeliveryStep, vault: CredentialsVault, now = Date.now()): boolean {
    if (step.tool !== 'mail_draft' || !goalOf(step.sessionId)) return false
    return atOnce(this.db, () => {
      const row = this.db.prepare(`SELECT d.draft,d.marker,d.intent,d.envelope,d.sender FROM delivery_steps d
        JOIN action_drafts a ON a.id=d.draft AND a.kind=d.kind
        WHERE d.session=? AND d.call_id=? AND d.tool=? AND d.kind='mail:send' AND d.proof='' AND d.sender<>''
          AND d.envelope<>'' AND a.status='failed' AND a.decided_by='nyx' AND a.bot='' AND a.requires_review=0`)
        .get(step.sessionId, step.callId, step.tool)
      if (!row || typeof row.marker !== 'string' || typeof row.draft !== 'string' ||
        typeof row.envelope !== 'string' || typeof row.intent !== 'string' || typeof row.sender !== 'string') return false
      const purpose = mailPurpose(step, row.draft, row.marker) + row.intent + row.sender
      // Existing post-RCPT records remain valid. Absence of either sealed record proves nothing.
      const at = Number(vault.unseal(row.envelope, 'smtp-ready:v1:' + purpose) ??
        vault.unseal(row.envelope, 'smtp-connect:v1:' + purpose))
      if (!Number.isSafeInteger(at) || at <= 0 || now < at || now - at > 300_000) return false
      const changed = this.db.prepare("UPDATE delivery_steps SET envelope='',credential='' WHERE marker=? AND envelope=? AND proof=''")
        .run(row.marker, row.envelope)
      if (changed.changes !== 1) return false
      this.db.prepare("UPDATE action_drafts SET result_output=? WHERE id=? AND status='failed'")
        .run('Interrupted before the SMTP message body. This attempt did not submit a message.', row.draft)
      return true
    })
  }

  /** Legacy receipts and unbound accounts are never sufficient to authorize another SMTP attempt. */
  retryable(step: DeliveryStep): boolean {
    return step.tool === 'mail_draft' && !!this.db.prepare(`SELECT 1 FROM delivery_steps d JOIN action_drafts a ON a.id=d.draft
      WHERE d.session=? AND d.call_id=? AND d.tool=? AND d.kind='mail:send' AND d.proof='' AND d.sender<>''
      AND a.kind=d.kind AND a.status='failed'`).get(step.sessionId, step.callId, step.tool)
  }

  /** A prior matching or uncertain write is never automatically repeated inside the same goal. */
  previous(sessionId: string, kind: string, payload: Record<string, unknown>, retry?: DeliveryStep, preparing = ''): 'same' | 'unknown' | undefined {
    const goal = goalOf(sessionId)
    if (!goal || !SUPPORTED.has(kind)) return undefined
    const digest = intent(kind, payload)
    if (retry) {
      if (goalOf(retry.sessionId) !== goal || !this.retryable(retry)) return 'unknown'
      // Reject a reconnected mailbox before staging a second owner-approvable draft.
      // The sealed credential binding is checked separately before the connection opens.
      const sender = (payload.technical as { senderId?: unknown } | undefined)?.senderId
      const original = this.db.prepare(`SELECT json_extract(COALESCE(NULLIF(a.edited_payload_json, ''), a.payload_json), '$.technical.senderId') AS sender
        FROM delivery_steps d JOIN action_drafts a ON a.id=d.draft WHERE d.session=? AND d.call_id=? AND d.tool=?`)
        .get(retry.sessionId, retry.callId, retry.tool)
      if (!original || original.sender !== (sender ?? null)) return 'unknown'
    }
    const row = this.db.prepare(`SELECT d.proof FROM delivery_steps d JOIN action_drafts a ON a.id=d.draft
      WHERE d.goal=? AND d.kind=? AND (d.intent=? OR d.proof='') AND a.status NOT IN ('pending','rejected')
      AND (a.status<>'failed' OR d.credential<>'' OR d.kind='mail:send')
      AND NOT (d.session=? AND d.call_id=? AND d.tool=? AND d.intent=? AND d.proof='' AND a.status='failed')
      AND d.marker<>?
      ORDER BY d.proof='' DESC LIMIT 1`).get(goal, kind, digest, retry?.sessionId ?? '', retry?.callId ?? '', retry?.tool ?? '', digest, preparing)
    return !row ? undefined : row.proof === '' ? 'unknown' : 'same'
  }

  /** A tool error is not a negative acknowledgement. Read durable transport state, never error text. */
  unresolved(sessionId: string, callId?: string): boolean {
    if (!goalOf(sessionId)) return false
    return this.db.prepare(`SELECT 1 FROM delivery_steps d JOIN action_drafts a ON a.id=d.draft
      WHERE d.session=? AND (? IS NULL OR d.call_id=?) AND a.status='failed' AND d.proof=''
      AND (d.credential<>'' OR d.kind='mail:send') LIMIT 1`).get(sessionId, callId ?? null, callId ?? null) !== undefined
  }

  /** Called after permission checks and the unique claim, before any outbound write. */
  start(step: DeliveryStep | undefined, draft: string, kind: string, payload: Record<string, unknown>, vault?: CredentialsVault, retry?: DeliveryStep): DeliveryAttempt | undefined {
    const goal = step && goalOf(step.sessionId)
    if (!step || !goal || !SUPPORTED.has(kind) || !/^[1-9]\d*:\d+$/.test(step.callId)) return undefined
    const marker = randomUUID().replaceAll('-', '')
    const digest = intent(kind, payload)
    this.db.prepare('INSERT INTO delivery_steps(session,call_id,tool,goal,draft,kind,intent,marker) VALUES (?,?,?,?,?,?,?,?)')
      .run(step.sessionId, step.callId, step.tool, goal, draft, kind, digest, marker)
    let sender = ''
    let envelope = ''
    let began = 0
    type Phase = 'initial' | 'connect' | 'ready' | 'sent' | 'refused' | 'closed'
    let phase: Phase = 'initial'
    const advance = (from: Phase, to: Phase): void => {
      if (phase !== from) throw new Error('SMTP checkpoint is not active.')
      // A failed claim is terminal for this wire. Keep the same age across both sealed checkpoints.
      phase = 'closed'
      if (to === 'connect') began = Date.now()
      // A retry or an unbound account must never create another recovery opportunity.
      const next = vault && sender && !retry && (to === 'connect' || to === 'ready')
        ? vault.seal(String(began), 'smtp-' + to + ':v1:' + mailPurpose(step, draft, marker) + digest + sender)
        : ''
      const result = this.db.prepare(`UPDATE delivery_steps SET envelope=?,credential=CASE WHEN ? THEN '' ELSE credential END
        WHERE marker=? AND draft=? AND kind=? AND session=? AND call_id=? AND tool=? AND goal=?
          AND intent=? AND sender=? AND proof='' AND envelope=?
          AND EXISTS(SELECT 1 FROM action_drafts WHERE id=? AND kind=? AND status='approved')`)
        .run(next, Number(to === 'refused'), marker, draft, kind, step.sessionId, step.callId, step.tool, goal, digest, sender, envelope, draft, kind)
      if (result.changes !== 1) throw new Error('SMTP draft is no longer active.')
      envelope = next
      phase = to
    }
    return {
      marker,
      ...(kind === 'mail:send' && step.tool === 'mail_draft' && vault ? {
        onConnectStart: () => advance('initial', 'connect'),
        onEnvelopeReady: () => advance('connect', 'ready'),
        // Invalidate the proof synchronously before a single byte of the body can leave.
        beforeData: () => advance('ready', 'sent'),
        onNotSent: () => {
          if (phase === 'connect' || phase === 'ready') advance(phase, 'refused')
        },
      } : {}),
      checkSender: tag => {
        const purpose = 'delivery-sender:v1:'
        const identity = tag(marker)
        if (retry) {
          const old = this.db.prepare(`SELECT marker,sender,draft FROM delivery_steps WHERE session=? AND call_id=? AND tool=? AND goal=? AND kind='mail:send' AND intent=? AND proof=''`)
            .get(retry.sessionId, retry.callId, retry.tool, goal, intent(kind, payload))
          if (!identity || !old || !vault || this.previous(step.sessionId, kind, payload, retry, marker) ||
            vault.unseal(String(old.sender), purpose + mailPurpose(retry, String(old.draft), String(old.marker))) !== tag(String(old.marker))) {
            throw new Error('The original sender or delivery changed. No retry sent.')
          }
        }
        if (vault && kind === 'mail:send' && identity) {
          if (phase !== 'initial' || sender) throw new Error('SMTP sender already bound.')
          sender = vault.seal(identity, purpose + mailPurpose(step, draft, marker))
          this.db.prepare("UPDATE delivery_steps SET sender=? WHERE marker=? AND proof=''").run(sender, marker)
        }
      },
      bind: token => { this.db.prepare("UPDATE delivery_steps SET credential=? WHERE marker=? AND credential=''").run(boundTo(marker, token), marker) },
      prepareMail: ({ accountId, messageId, sha256 }) => {
        if (!vault || kind !== 'mail:send') throw new Error('Missing mail evidence store.')
        const reference = vault.seal(JSON.stringify({ accountId, messageId, sha256 }), mailPurpose(step, draft, marker))
        const changed = this.db.prepare("UPDATE delivery_steps SET credential=? WHERE marker=? AND credential='' AND proof=''")
          .run(reference, marker)
        if (changed.changes !== 1) throw new Error('Cannot save mail evidence.')
      },
      record: proof => {
        if (proof !== expected(kind)) throw new Error('Unexpected delivery proof.')
        this.confirm(step, marker, draft, proof)
      },
    }
  }

  /** Commit before QUIT, IMAP bookkeeping or handing a result back to the model. */
  private confirm(step: DeliveryStep, marker: string, draft: string, proof: DeliveryProof, reference?: string): void {
    atOnce(this.db, () => {
      // A lookup can race deletion, reassignment or a new receipt in another process.
      // Only the exact record that was examined may be upgraded from unknown.
      const recorded = this.db.prepare(`UPDATE delivery_steps SET proof=?, observed_at=?, credential='', sender='', envelope=''
        WHERE marker=? AND draft=? AND session=? AND call_id=? AND tool=? AND proof='' AND (? IS NULL OR credential=?)`)
        .run(proof, Date.now(), marker, draft, step.sessionId, step.callId, step.tool, reference ?? null, reference ?? null)
      if (recorded.changes !== 1) {
        const existing = this.db.prepare(`SELECT 1 FROM delivery_steps d JOIN action_drafts a ON a.id=d.draft AND a.kind=d.kind
          WHERE d.marker=? AND d.draft=? AND d.session=? AND d.call_id=? AND d.tool=? AND d.proof=? AND a.status='executed'`)
          .get(marker, draft, step.sessionId, step.callId, step.tool, proof)
        if (!existing) throw new Error('Stale delivery proof.')
      } else {
        const updated = this.db.prepare("UPDATE action_drafts SET status='executed', result_output=? WHERE id=? AND status IN ('approved','failed')")
          .run(JSON.stringify({ receipt: proof }), draft)
        if (updated.changes !== 1) throw new Error('Stale draft receipt.')
      }
    })
  }

  async check(step: DeliveryStep, ctx: ConnectorExecContext, signal: AbortSignal, mayLook: (kind: string) => boolean, mail?: MailProbe, onEmpty?: () => void): Promise<DeliveryProof | undefined> {
    const row = this.db.prepare(`SELECT d.kind,d.marker,d.draft,d.proof,d.credential FROM delivery_steps d
      JOIN action_drafts a ON a.id=d.draft AND a.kind=d.kind
      WHERE session=? AND call_id=? AND tool=? AND d.envelope='' AND ((d.proof<>'' AND a.status='executed') OR (d.proof='' AND a.status IN ('failed','approved')))`)
      .get(step.sessionId, step.callId, step.tool) as unknown as Attempt | undefined
    if (!row || !SUPPORTED.has(row.kind)) return undefined
    const proof = expected(row.kind)
    if (row.proof === proof) return proof
    if (row.kind === 'mail:send' && row.proof === 'mail-sent-copy') return 'mail-sent-copy'
    if (row.proof || !row.credential || signal.aborted || !mayLook(row.kind)) return undefined
    try {
      if (row.kind === 'mail:send') {
        if (!mail || row.credential.length > 4096) return undefined
        const raw = mail.vault.unseal(row.credential, mailPurpose(step, row.draft, row.marker))
        if (!raw) return undefined
        const mayRead = (): boolean => !signal.aborted && mayLook(row.kind)
        if (!await mail.verify(JSON.parse(raw) as MailEvidence, signal, mayRead, onEmpty) || !mayRead()) return undefined
        this.confirm(step, row.marker, row.draft, 'mail-sent-copy', row.credential)
        return 'mail-sent-copy'
      }
      const draft = this.db.prepare('SELECT edited_payload_json, payload_json FROM action_drafts WHERE id=?').get(row.draft)
      if (!draft) return undefined
      const payload = JSON.parse(String(draft.edited_payload_json || draft.payload_json)) as { calendarId?: unknown }
      if (!await lookup(row, typeof payload.calendarId === 'string' ? payload.calendarId : 'primary', ctx, signal, mayLook, onEmpty)) return undefined
      if (signal.aborted || !mayLook(row.kind)) return undefined
      this.confirm(step, row.marker, row.draft, proof, row.credential)
      return proof
    } catch {
      // Invalid data, timeouts, removed permissions and absence all leave the original uncertainty in place.
      return undefined
    }
  }
}
