/**
 * What the app and `nyx setup` share about setting her up: the parts that the owner can choose, what a real call
 * said about each of them, and where that is kept.
 * @module @nyx-os/web/setup-record
 */

import { createHash } from 'node:crypto'
import type { SearchTrial } from '@nyx-os/agent'
import type { AccountBook, AccountView } from '@nyx-os/forge'
import type { CredentialsVault, SettingsStore } from '@nyx-os/kernel'

export const STEP_IDS = ['you', 'model', 'search', 'accounts', 'telegram', 'more', 'asks', 'phone', 'first'] as const
export type StepId = typeof STEP_IDS[number]

/** `works`: a real call showed it. `weak`: it works, but not reliably. `broken`: a real call failed. */
export interface CheckResult {
  readonly state: 'works' | 'weak' | 'broken'
  readonly words: string
}
export interface Check extends CheckResult {
  readonly at: number
  /** What was tried. After a change it says nothing any more. */
  readonly of: string
}

export interface SavedSetup {
  readonly checks?: Readonly<Record<string, Check>>
  /** The steps that the owner finished or left out. */
  readonly passed?: readonly string[]
  readonly isFinished?: boolean
  readonly isHidden?: boolean
  /** She was in use before this setup existed, so the owner made the first choices long ago. */
  readonly isOlder?: boolean
}

export class SetupRecord {
  private readonly settings: () => SettingsStore
  private readonly wasInUse: () => boolean

  /** @param wasInUse whether she had talked with her owner before anything here was saved */
  constructor(settings: () => SettingsStore, wasInUse: () => boolean) {
    this.settings = settings
    this.wasInUse = wasInUse
  }

  read(): SavedSetup {
    const saved = this.settings().get('setup')
    return typeof saved === 'object' && saved !== null && !Array.isArray(saved) ? saved as SavedSetup : {}
  }
  get isOlder(): boolean { return this.read().isOlder ?? (this.settings().get('setup') === undefined && this.wasInUse()) }
  save(patch: SavedSetup): void { this.settings().set('setup', { ...this.read(), isOlder: this.isOlder, ...patch }) }
  keep(id: StepId, result: CheckResult, of: string): Check {
    const check = { state: result.state, words: result.words, of, at: Date.now() }
    this.save({ checks: { ...this.read().checks, [id]: check } })
    return check
  }
  pass(id: StepId): void { this.save({ passed: [...new Set([...this.read().passed ?? [], id])] }) }
}

export interface SearchService {
  readonly key: string
  readonly label: string
  /** Where the owner gets the key. A server of their own has none. */
  readonly page: string
  readonly about: string
}
export const SEARCH_SERVICES: readonly SearchService[] = [
  { key: 'TAVILY_API_KEY', label: 'Tavily', page: 'https://app.tavily.com', about: '1,000 searches a month are free, and it asks for no card.' },
  { key: 'BRAVE_API_KEY', label: 'Brave Search', page: 'https://api-dashboard.search.brave.com', about: 'An index of its own. About 1,000 searches a month are covered by its free credit.' },
  { key: 'SEARXNG_URL', label: 'Your own SearXNG server', page: '', about: 'The most private way, if you run one already.' },
]

/** @param hasService whether the owner chose one of the services above */
export function judgeSearch(trial: SearchTrial, hasService: boolean): CheckResult {
  if (!trial.works) return { state: 'broken', words: trial.problems.join(' ') }
  if (trial.with !== 'DuckDuckGo') return { state: 'works', words: `It works, with ${trial.with}.` }
  return { state: 'weak', words: hasService ? `Only DuckDuckGo answers right now. ${trial.problems.join(' ')}` : 'It works right now with DuckDuckGo, which often turns away servers.' }
}

/** The owner's one choice for every step that reaches other people. */
export const OUTSIDE_SETTING = 'outsideSteps'
export const OUTSIDE_CHOICES = [
  { id: 'ask', label: 'Ask me first', about: 'You see every mail, message and post before it goes out.', words: 'She shows you what she wants to send, and sends it when you say yes.' },
  { id: 'go', label: 'Go ahead', about: 'She writes by herself to people whom you named or wrote to before. For somebody new she still asks after she read a mail or a page.', words: 'She writes by herself to people whom you named or wrote to before.' },
] as const

/** Which bot and which accounts were tried, without showing either. */
export const telegramMark = (vault: CredentialsVault): string => createHash('sha256').update(`${vault.resolve('TELEGRAM_BOT_TOKEN') ?? ''} ${vault.resolve('TELEGRAM_ALLOWED_USER_IDS') ?? ''}`).digest('hex').slice(0, 16)
export const telegramWorks = (bot: string): CheckResult => ({ state: 'works', words: `Write to her at @${bot}. She answers only you.` })

/** Without a mailbox of her own, because having one says nothing about the owner's mail. */
export const ownersAccounts = (book: AccountBook | undefined): AccountView[] => book?.list().filter(item => !item.isHers) ?? []

/** Read a little from every account, so that the owner sees that it is really theirs. */
export async function tryAccounts(book: AccountBook): Promise<CheckResult> {
  const all = ownersAccounts(book)
  const problems: string[] = []
  const seen: string[] = []
  const mailboxes = all.filter(item => item.hasMail)
  const counts = await Promise.all(mailboxes.map(async ({ id, address }) => {
    try {
      const { mails, more } = await book.search({ unread: true, limit: 1, account: id })
      return mails.length + more
    } catch (error) {
      problems.push(`${mailboxes.length === 1 ? '' : `${address}: `}${error instanceof Error ? error.message : String(error)}`)
      return 0
    }
  }))
  const unread = counts.reduce((sum, count) => sum + count, 0)
  if (mailboxes.length > problems.length) seen.push(unread === 0 ? 'no unread mail' : unread === 1 ? '1 unread mail' : `${unread} unread mails`)
  if (all.some(item => item.hasCalendar)) {
    const found = await book.events(Date.now(), Date.now() + 7 * 86_400_000)
    const next = found.events.find(event => event.start >= Date.now())?.title ?? ''
    if (next !== '') seen.push(`next in your calendar: ${next}`)
    problems.push(...found.problems)
  }
  if (problems.length > 0) return { state: 'broken', words: problems.join(' ').slice(0, 400) }
  return { state: 'works', words: seen.length === 0 ? 'She can read it.' : `She can read it: ${seen.join(', ')}.` }
}
