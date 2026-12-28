/**
 * Whether a mail is one of those that a plan waits for.
 * @module @nyx-os/agent/mail-match
 */

/** One that came since the last look. */
export interface NewMail {
  readonly id: string
  readonly from: string
  readonly address: string
  readonly subject: string
  readonly when: string
  readonly account?: string
  readonly text: string
}

/** What she needs of the owner's mail accounts. They live in `@nyx-os/forge`, which doesn't know this package. */
export interface MailSource {
  readonly accounts: {
    list(): readonly { readonly id: string, readonly hasMail: boolean }[]
    newMail(id: string, mark: string | undefined): Promise<{ readonly mark: string, readonly mails: readonly NewMail[] }>
  }
  listDrafts?(status?: 'rejected', bot?: string): readonly DraftNews[]
}

/** What she needs to know of a draft that the owner decided. */
export interface DraftNews {
  readonly bot: string | null
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly status: 'pending' | 'approved' | 'rejected' | 'executed' | 'failed'
  readonly payloadJson: string
  readonly editedPayloadJson: string
  readonly decidedAt?: number
  readonly decidedBy: string
}

/** Whether something fits one of the owner's words. No words fit everything. */
export const fits = (words: string | undefined, isFit: (word: string) => boolean): boolean => {
  const wanted = (words ?? '').toLowerCase().split(',').map(word => word.trim()).filter(word => word !== '')
  return wanted.length === 0 || wanted.some(isFit)
}

/** Everybody can write any name in front of their address. So a word that looks like an address counts only for the address. */
export function isFrom(word: string, { from, address }: { readonly from: string, readonly address: string }): boolean {
  const real = address.toLowerCase()
  // Her own tools show a sender as "Lan <lan@example.com>".
  word = (/<([^<>]+)>/.exec(word)?.[1] ?? word).replace(/^mailto:/, '').trim()
  if (word.startsWith('@')) return real.endsWith(word)
  if (word.endsWith('@')) return real.startsWith(word)
  if (word.includes('@')) return real === word
  if (/^\S+\.\S{2,}$/.test(word)) {
    if (real.endsWith(`@${word}`) || real.endsWith(`.${word}`)) return true
    // "J.Crew" is a name, and "bank.example" a site that somebody could put into their name.
    const ending = word.split('.').at(-1) ?? ''
    if (!/^(?:com|net|org|edu|gov|mil|int|biz|io|co|us|uk|de|fr|ca|au|eu|nl|es|ch|at|in|jp|cn|ru|br|me|tv|ai|vn|ie|it|pl|se|no|dk|fi|be|nz|za|kr|sg|hk|tw|th|my|ph|mx|ar|cl|pt|gr|cz|hu|ro|tr|il|ae|bank|app|dev|shop|store|online|info|insurance|finance|money|pay|credit)$/.test(ending) && real.startsWith(`${word}@`)) return true
    if (ending.length <= 3 || /^(?:info|shop|store|online|club|site|tech|name|email|cloud|app|example|bank|live|life|world|group|team|news|email|company)$/.test(ending)) return false
  }
  return from.toLowerCase().includes(word)
}
