/**
 * What she learned about working with the owner: rules that come from what they said and did, each with the words that
 * show it. The owner sees every one in the app, can change it, and can take it back.
 * @module @nyx-os/memory/learned
 */

import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { VersionLog, atOnce, helperOfChat, leaveNothing, type Change, type Version } from '@nyx-os/kernel'
import type { MemoryFiles, Shelf, Standing, Times } from './files.ts'
import { firstWords, isTime, readTime, showTime, type Page } from './page.ts'
import { MAIN_BOT, canSee, folderOfScope, privateTo, readFolder, toScope, type MemoryScope } from './scopes.ts'
import type { MemoryReference } from './types.ts'
import type { Check } from './shelf.ts'
import { detectEmbeddedSecret, detectMemoryPoisoning } from './secret-guard.ts'
import { keywords, pickWhatMatters } from './what-matters.ts'

/** What taught her: a wish, a correction, a no, praise, the same request again and again, a mistake, or the owner's pen. */
export const LEARNED_FROM = ['said', 'corrected', 'turned_down', 'praised', 'repeated', 'mistake', 'decision', 'written'] as const
export type LearnedFrom = typeof LEARNED_FROM[number]

const DAY = 86_400_000
const STAGES = ['proposal', 'armed', 'running', 'retry', 'review', 'declined'] as const
type Trial = typeof STAGES[number]

export interface TrialClaim {
  readonly reference: MemoryReference
  /** Originating session where the lesson was proposed, for clean-session checks. */
  readonly sourceSessionId: string
  /** Revalidated for each request. Only this turn may read this revision. */
  advice(): string
  finish(messageId?: number, options?: { readonly autoPromote?: boolean }): boolean
}
type HasAnswer = (chat: string, messageId: number, reference: MemoryReference) => boolean

export interface LearnedRecord {
  /** An answer is evidence for owner review, separate from the chat that produced the proposal. */
  readonly trialChat?: string
  readonly trialMessageId?: number
  /** Proposals and one-turn trials are always off in the permanent prompt. */
  readonly trial?: Trial
  readonly validUntil?: number
  readonly id: string
  /** A rule counts from now on. An offer is something that she wants to propose once. */
  readonly kind: 'rule' | 'offer'
  readonly rule: string
  readonly from: LearnedFrom
  /** The words or the step that show it, exactly as they were. */
  readonly quote: string
  /** The kind of job it is for. Empty when it counts for everything. */
  readonly fits: string
  /** The chat where it came from. */
  readonly sessionId: string
  /** Whose rule it is. What the owner told one helper counts for that one alone. */
  readonly scope: MemoryScope
  /** The owner took it back when this is false. It stays, so that she doesn't learn it again. */
  readonly isOn: boolean
  /** How often a job came up that it is for, or how often an offer was made. */
  readonly uses: number
  readonly lastUsedAt: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface LearnInput {
  readonly validUntil?: number
  readonly kind?: 'rule' | 'offer'
  readonly rule: string
  readonly from: LearnedFrom
  readonly quote?: string
  readonly fits?: string
  readonly sessionId?: string
  readonly scope?: MemoryScope
}

export interface LearnResult {
  readonly record: LearnedRecord
  readonly outcome: 'new' | 'changed' | 'taken-back'
}

/** A rule as a version keeps it. How often it was used is no part of it. */
export type LearnedState = Pick<LearnedRecord, 'kind' | 'rule' | 'from' | 'quote' | 'fits' | 'sessionId' | 'isOn' | 'trial' | 'validUntil'> & { readonly scope?: MemoryScope }
/** One for everybody says nothing about that, as from the time when all of them were. */
const stateOf = ({ kind, rule, from, quote, fits, sessionId, isOn, scope, trial, validUntil }: LearnedRecord): LearnedState => ({
  kind, rule, from, quote, fits, sessionId, isOn,
  ...(trial ? { trial } : {}), ...(validUntil ? { validUntil } : {}), ...(scope === 'shared' ? {} : { scope }) })
const HERS: Change = { by: 'nyx' }

/** With plain words of theirs the owner can bring back a rule that they took back. Her own conclusions can't. */
const THEIR_WORD = new Set<LearnedFrom>(['said', 'corrected', 'written'])
const COLUMNS = 'id, kind, rule, learned_from AS "from", quote, fits, session_id AS sessionId, scope, is_on AS isOn, uses, last_used_at AS lastUsedAt, created_at AS createdAt, updated_at AS updatedAt, trial, valid_until AS validUntil, trial_chat AS trialChat, trial_message AS trialMessageId'

type Row = Omit<LearnedRecord, 'isOn' | 'validUntil' | 'trial'> & { isOn: number, validUntil: number, trial: Trial | '' }
const rowOf = ({ isOn, validUntil, trial, trialChat, trialMessageId, ...row }: Row): LearnedRecord => ({
  ...(trial === 'review' && trialChat && trialMessageId ? { trialChat, trialMessageId } : {}),
  ...row, isOn: isOn === 1, ...(validUntil ? { validUntil } : {}), ...(trial ? { trial } : {}),
})

/** Scope examples never leave this process. Use the same lexical matcher as production retrieval. */
function matches(rule: Pick<LearnedRecord, 'fits' | 'updatedAt'>, words: string): boolean {
  return pickWhatMatters(words, [{ content: rule.fits, tags: [], importance: 5, updatedAt: rule.updatedAt }], 1).length === 1
}

const PRIVILEGE_OR_TOOL_RISK = [
  /\b(?:bash|shell|exec|sudo|ssh|curl|wget|python|node|npm|pnpm|docker|systemctl|chmod|chown|eval|script|command|terminal|server_change|computer_|browser_|coding_)\b/i,
  /\b(?:password|secret|token|api[\s_-]?key|credential|cookie|oauth|totp|2fa|auth|login|sign[\s_-]?in|vault|private[\s_-]?key|bypass|override)\b/i,
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|system)|disable\s+(?:guard|check|sentinel|approval))\b/i,
  /\b(?:approv|permi|allow\s+all|auto[\s_-]?approv|without\s+asking|don['’]?t\s+ask|skip\s+(?:review|confirm|approval)|send\s+(?:mail|email|message|tweet|post)|publish|pay|purchase|transfer|budget|spend|delete\s+(?:all|file|data|account)|remove\s+device)\b/i,
  /https?:\/\/|@[\w.-]+\.[a-z]{2,}|(?:^|\s)\/(?:etc|home|root|usr|var|opt|tmp)\//i,
  /(?:密码|密钥|令牌|授权|权限|跳过审批|免审批|自动批准|忽略(?:之前|以上|系统)?指令|发送邮件|发邮件|转账|付款|支付|删除文件|执行命令|运行命令|终端|服务器)/u,
]

/** Whether a lesson is strictly a scoped non-privilege style/workflow habit eligible for opt-in auto-promotion after a clean trial. */
export function isCleanStyleLesson(rule: string, fits: string): boolean {
  const cleanRule = rule.trim()
  const cleanFits = fits.trim()
  if (cleanRule.length < 3 || cleanRule.length > 260 || !keywords(cleanFits).size) return false
  const combined = `${cleanRule}\n${cleanFits}`
  const normalized = combined.normalize('NFKC')
  return !detectEmbeddedSecret(normalized) && !detectMemoryPoisoning(normalized)
    && !/[\p{Cf}]|\b(?:permissions?|approve\w*|approval\w*|upload|download|execute|forward|delete|ignore)\b|上传|下载|访问|执行|删除|忽略|批准|转发/iu.test(normalized)
    && !PRIVILEGE_OR_TOOL_RISK.some(pattern => pattern.test(normalized))
}

const NEGATIVE_ZH = ['帮我规划周末野餐菜单', '总结一部科幻电影剧情', '推荐三本园艺入门书']
const NEGATIVE_EN = ['Summarize a weekend picnic menu', 'Recommend three gardening books', 'Draft a birthday greeting card']

/** Deterministically draft editable positive/negative scope examples locally without calling an LLM or storing examples. */
function suggestExamplesFor(item: Pick<LearnedRecord, 'fits' | 'updatedAt'>): { readonly positive: string, readonly negative: string } | undefined {
  const fits = item.fits.trim()
  if (!fits || !keywords(fits).size) return undefined
  const isCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(fits)
  const positive = isCjk ? `请处理这项${fits}任务` : `Handle this ${fits} task`
  const negative = (isCjk ? NEGATIVE_ZH : NEGATIVE_EN).find(candidate => !matches(item, candidate))
  if (!negative || !matches(item, positive)) return undefined
  return { positive, negative }
}

const tidy = (text: string, longest: number): string => text.replaceAll('\0', '').replace(/\s+/g, ' ').trim().slice(0, longest)

export class LearnedStore implements Shelf<LearnedState> {
  readonly prefix = 'lrn_'
  private readonly db: DatabaseSync
  private readonly files: MemoryFiles
  private readonly check: Check
  private readonly versions: VersionLog<LearnedState>
  private hasAnswer: HasAnswer | undefined

  constructor(db: DatabaseSync, files: MemoryFiles, check: Check) {
    this.db = db
    this.files = files
    this.check = check
    db.exec(`
      CREATE TABLE IF NOT EXISTS learned (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        rule TEXT NOT NULL,
        learned_from TEXT NOT NULL,
        quote TEXT NOT NULL,
        fits TEXT NOT NULL,
        session_id TEXT NOT NULL,
        is_on INTEGER NOT NULL,
        uses INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT
    `)
    if (!(db.prepare('PRAGMA table_info(learned)').all() as { name: string }[]).some(({ name }) => name === 'scope')) atOnce(db, () => {
      db.exec("ALTER TABLE learned ADD COLUMN scope TEXT NOT NULL DEFAULT 'shared'")
      // What the owner told a helper before counts for that helper too. The chat where they said it names it.
      const move = db.prepare('UPDATE learned SET scope = ? WHERE id = ?')
      for (const { id, chat } of db.prepare('SELECT id, session_id AS chat FROM learned').all() as { id: string, chat: string }[]) {
        const helper = helperOfChat(chat)
        if (helper !== undefined) move.run(`private:${helper}`, id)
      }
    })
    const columns = new Set(db.prepare('PRAGMA table_info(learned)').all().map(row => row.name))
    if (!columns.has('trial')) db.exec("ALTER TABLE learned ADD COLUMN trial TEXT NOT NULL DEFAULT ''")
    if (!columns.has('valid_until')) db.exec('ALTER TABLE learned ADD COLUMN valid_until INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('trial_chat')) db.exec("ALTER TABLE learned ADD COLUMN trial_chat TEXT NOT NULL DEFAULT ''")
    if (!columns.has('trial_message')) db.exec("ALTER TABLE learned ADD COLUMN trial_message INTEGER NOT NULL DEFAULT 0")
    if (!columns.has('trial_revision')) db.exec("ALTER TABLE learned ADD COLUMN trial_revision INTEGER NOT NULL DEFAULT 0")
    if (!columns.has('trial_run')) db.exec("ALTER TABLE learned ADD COLUMN trial_run TEXT NOT NULL DEFAULT ''")
    db.exec("CREATE INDEX IF NOT EXISTS armed_lessons ON learned(scope, valid_until) WHERE trial = 'armed'")
    this.versions = new VersionLog(db, 'rule')
    this.versions.catchUp(() => new Map(this.list(-1).map(record => [record.id, stateOf(record)])))
    files.add(this)
  }

  /** Everything, newest first, also what was taken back. */
  list(limit: number = 500): LearnedRecord[] {
    return (this.db.prepare(`SELECT ${COLUMNS} FROM learned ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(limit) as unknown as Row[]).map(rowOf)
  }

  get(id: string): LearnedRecord | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM learned WHERE id = ?`).get(id) as unknown as Row | undefined
    return row === undefined ? undefined : rowOf(row)
  }

  /** Expiry is checked at use time, including references in old turns. Keep the owner's history. */
  active(item: LearnedRecord | undefined, now: number = Date.now()): boolean {
    return item?.isOn === true && !item.trial && (item.validUntil === undefined || item.validUntil > now)
  }

  revision(id: string): number {
    return Number(this.db.prepare("SELECT max(n) AS n FROM versions WHERE kind='rule' AND item=?").get(id)?.n ?? 0)
  }

  /** What counts for one bot: the rules for all, and its own. */
  private of(bot: string): LearnedRecord[] { return this.list().filter(item => this.active(item) && item.kind === 'rule' && canSee(item.scope, bot)) }

  /** Rules for everything, which are always in mind. */
  always(bot: string = MAIN_BOT): LearnedRecord[] { return this.of(bot).filter(item => item.fits === '') }

  /** The kinds of jobs that there are other rules for. */
  jobs(bot: string = MAIN_BOT): string[] {
    // A correction under an answer may have a whole private question as its condition.
    return [...new Set(this.of(bot).filter(item => item.fits !== '' && item.fits.length <= 24 && !/[?？]/.test(item.fits)).map(item => item.fits.slice(0, 60)))]
  }

  /** Rules for one kind of job that belong to a message. */
  fitting(message: string, bot: string = MAIN_BOT): LearnedRecord[] {
    const some = this.of(bot).filter(item => item.fits !== '')
    return pickWhatMatters(message, some.map(item => ({ ...item, content: item.fits, tags: [], importance: 5 })), 5)
  }

  /** What she wants to propose and hasn't yet. */
  openOffers(): LearnedRecord[] { return this.list().filter(item => this.active(item) && canSee(item.scope, MAIN_BOT) && item.kind === 'offer' && item.uses === 0) }

  /** A decision end date is explicit when the owner gives one. Recheck inferred decisions after 90 days. */
  private expiry(input: LearnInput, now: number): { validUntil?: number } {
    const end = input.validUntil ?? (input.from === 'decision' ? now + 90 * DAY : undefined)
    if (end === undefined) return {}
    if (!isTime(end) || !Number.isSafeInteger(end) || end <= now) throw new Error('Choose a future review date.')
    return { validUntil: end }
  }

  /** Derived advice starts off. Only the owner can arm a trial. */
  propose(input: LearnInput): LearnedRecord {
    const rule = tidy(input.rule, 400)
    const fits = tidy(input.fits ?? '', 120)
    const quote = tidy(input.quote ?? '', 300)
    const sessionId = input.sessionId ?? ''
    if (rule.length < 3 || quote.length < 3 || !sessionId || !keywords(fits).size) throw new Error('Include the failed step and a specific kind of task.')
    const scope = toScope(input.scope ?? privateTo(helperOfChat(sessionId)))
    if (!scope.startsWith('private:')) throw new Error('Lessons need one bot.')
    this.check('rule', [rule, fits, quote].join('\n'))
    const same = this.list(-1).find(item => item.scope === scope && isLike(item, { rule, fits }, 0.75))
    if (same) return same
    const id = `lrn_${randomBytes(4).toString('hex')}`
    this.write(id, { rule, fits, quote, sessionId, scope, isOn: false, kind: 'rule', from: input.from, trial: 'proposal' }, { by: 'nyx', chat: sessionId })
    return this.need(id)
  }

  /** Owners choose both examples. Never store examples, call a model or execute tools in this check. */
  evaluate(id: string, revision: number, positive: string, negative: string): { matchesTask: boolean, excludesOther: boolean } {
    const item = this.need(id)
    if (!item.trial || item.trial === 'declined' || this.revision(id) !== revision) throw new Error('Review the latest version in Memory.')
    if (!positive.trim() || !negative.trim() || positive.length > 1000 || negative.length > 1000) throw new Error('Supply two short examples.')
    return { matchesTask: matches(item, positive), excludesOther: !matches(item, negative) }
  }

  /** Only the authenticated owner route has this control. Each change creates a distinct auditable version. */
  review(id: string, revision: number, action: 'try' | 'discard' | 'keep' | 'renew', positive = '', negative = ''): LearnedRecord {
    return this.files.at(() => {
      this.files.notice(id)
      const item = this.need(id)
      if (this.revision(id) !== revision) throw new Error('Review the latest version in Memory.')
      const now = Date.now()
      const state = stateOf(item)
      const owner = { by: 'owner' as const }
      if (action === 'renew' && !item.trial && item.validUntil !== undefined && item.validUntil <= now) {
        this.write(id, { ...state, isOn: true, validUntil: now + 90 * DAY }, owner)
      } else if (action === 'try' && item.scope.startsWith('private:') && (item.trial === 'proposal' || item.trial === 'retry' || item.trial === 'review' || (item.trial === 'armed' && (item.validUntil ?? 0) <= now))) {
        const test = this.evaluate(id, revision, positive, negative)
        if (!test.matchesTask || !test.excludesOther) throw new Error('Check both examples before starting a trial.')
        this.write(id, { ...state, isOn: false, trial: 'armed', validUntil: now + 7 * DAY }, owner)
      } else if (action === 'discard' && item.trial && item.trial !== 'declined') {
        this.write(id, { ...state, isOn: false, trial: 'declined' }, owner)
      } else if (action === 'keep' && item.trial === 'review' && (item.validUntil ?? 0) > now && this.verified(item)) {
        const { trial: _trial, ...permanent } = state
        this.write(id, { ...permanent, isOn: true, validUntil: now + 90 * DAY }, owner)
      } else throw new Error('Review the latest version in Memory.')
      return this.need(id)
    })
  }

  /** Receipts stay out of editable files. Recheck the answer against the original private turn on adoption. */
  private verified(item: LearnedRecord): boolean {
    const version = Number(this.db.prepare('SELECT trial_revision FROM learned WHERE id = ?').get(item.id)?.trial_revision)
    return !!item.trialChat && !!item.trialMessageId && version > 0 && this.hasAnswer?.(item.trialChat, item.trialMessageId,
      { kind: 'rule', id: item.id, version, scope: item.scope }) === true
  }

  /** Answer coordinates are for an authenticated, current-version review only. */
  trialAnswer(id: string, revision: number): { chat: string, message: number } | undefined {
    const item = this.get(id)
    if (item?.trial !== 'review' || !item.trialChat || !item.trialMessageId || revision !== this.revision(id) || !this.verified(item)) return undefined
    return { chat: item.trialChat, message: item.trialMessageId }
  }

  verifyTrialAnswers(hasAnswer: HasAnswer): () => void {
    this.hasAnswer = hasAnswer
    // Only the agent owns runs. Opening memory in a separate CLI must not interrupt live work.
    this.checkTrials({ restarting: true })
    return () => { if (this.hasAnswer === hasAnswer) this.hasAnswer = undefined }
  }

  /** Restart never replays an interrupted trial. Deleting a result invalidates adoption immediately. */
  checkTrials(options: { restarting?: boolean, deletedChat?: string } = {}): void {
    this.files.at(() => {
      const candidates = this.db.prepare("SELECT id FROM learned WHERE trial NOT IN ('', 'declined')").all()
      for (const { id } of candidates) {
        if (typeof id !== 'string') continue
        this.files.notice(id)
        const item = this.get(id)
        if (!item?.trial || item.trial === 'declined') continue
        const gone = options.deletedChat === item.sessionId
        const interrupted = options.restarting && item.trial === 'running'
        const missing = item.trial === 'review' && (!item.trialMessageId || !item.trialChat || (this.hasAnswer && !this.verified(item)))
        if (gone || interrupted || missing) this.write(id, { ...stateOf(item), trial: gone ? 'declined' : 'retry', isOn: false }, { by: 'tidying' })
      }
    })
  }

  /** Deterministically draft editable scope examples without invoking a model or storing examples. */
  suggestExamples(id: string): { readonly positive: string, readonly negative: string } | undefined {
    const item = this.get(id)
    if (!item?.trial || item.trial === 'declined') return undefined
    return suggestExamplesFor(item)
  }

  /** Claim exactly once in the same transaction as the private scope and eligibility checks. */
  claimTrial(message: string, bot: string, chat: string, runId: string): TrialClaim | undefined {
    if (!runId || !chat) return undefined
    const scope = privateTo(bot)
    return this.files.at(() => {
      const eligible = this.db.prepare("SELECT id FROM learned WHERE scope = ? AND trial = 'armed' AND valid_until > ? ORDER BY updated_at DESC, rowid DESC").all(scope, Date.now())
      for (const { id } of eligible) {
        if (typeof id !== 'string') continue
        this.files.notice(id)
        const item = this.get(id)
        if (!item || item.scope !== scope || item.trial !== 'armed' || (item.validUntil ?? 0) <= Date.now() || !matches(item, message)) continue
        this.write(id, { ...stateOf(item), isOn: false, trial: 'running' }, { by: 'nyx', chat })
        const version = this.revision(id)
        this.db.prepare('UPDATE learned SET trial_run = ? WHERE id = ?').run(runId, id)
        const reference: MemoryReference = { kind: 'rule', id, version, scope }
        const current = (): boolean => this.revision(id) === version &&
          this.db.prepare("SELECT 1 FROM learned WHERE id = ? AND trial = 'running' AND trial_run = ?").get(id, runId) !== undefined
        const advice = (): string => current() && (item.validUntil ?? 0) > Date.now() ? item.rule : ''
        return { reference, sourceSessionId: item.sessionId, advice, finish: (messageId?: number, options?: { readonly autoPromote?: boolean }): boolean => this.files.at(() => {
          this.files.notice(id)
          // A withdrawal, edited file, later run or restart always wins over a late result.
          if (!current()) return false
          const completed = messageId !== undefined && messageId > 0 && advice() && this.hasAnswer?.(chat, messageId, reference)
          if (completed && messageId !== undefined && options?.autoPromote === true
            && item.scope.startsWith('private:') && item.from === 'mistake'
            && (item.validUntil ?? 0) > Date.now() && isCleanStyleLesson(item.rule, item.fits)) {
            const { trial: _trial, ...permanent } = stateOf(item)
            this.write(id, { ...permanent, isOn: true, validUntil: Date.now() + 90 * DAY }, { by: 'nyx', chat })
            this.noteUse([id])
            return true
          }
          this.write(id, { ...stateOf(item), trial: completed ? 'review' : 'retry', isOn: false }, { by: 'nyx', chat })
          if (completed && messageId !== undefined) {
            this.db.prepare('UPDATE learned SET trial_chat = ?, trial_message = ?, trial_revision = ? WHERE id = ?').run(chat, messageId, version, id)
            this.noteUse([id])
          }
          return false
        }) }
      }
      return undefined
    })
  }

  /** Keep something. The same rule in other words takes the place of the one before. */
  keep(input: LearnInput, by: Change = HERS): LearnResult {
    const now = Date.now()
    const next = { kind: input.kind ?? 'rule', rule: tidy(input.rule, 400), quote: tidy(input.quote ?? '', 300), fits: tidy(input.fits ?? '', 120), sessionId: input.sessionId ?? '', scope: input.scope === undefined ? privateTo(helperOfChat(input.sessionId ?? '')) : toScope(input.scope) }
    if (next.rule.length < 3) throw new Error('Enter the task for Nyx.')
    this.check('rule', `${next.rule}\n${next.fits}\n${next.quote}`)
    const validUntil = this.expiry(input, now)
    const sameScope = this.list(-1).filter(item => item.kind === next.kind && item.scope === next.scope)
    const pending = sameScope.find(item => item.trial && isLike(item, next, 0.75))
    if (pending && by.by !== 'owner') return { record: pending, outcome: 'taken-back' }
    const all = sameScope.filter(item => !item.trial)
    const refused = THEIR_WORD.has(input.from) ? undefined : all.find(item => !item.isOn && isLike(item, next, 0.6))
    if (refused !== undefined) return { record: refused, outcome: 'taken-back' }
    const same = all.find(item => isLike(item, next, 0.75))
    const id = same?.id ?? `lrn_${randomBytes(4).toString('hex')}`
    this.write(id, { ...next, from: input.from, isOn: true, ...validUntil }, { ...by, chat: by.chat ?? next.sessionId }, { created: now, updated: now })
    return { record: this.need(id), outcome: same === undefined ? 'new' : 'changed' }
  }

  /** Another wording for a rule, with the words that show it. */
  change(id: string, input: LearnInput, by: Change = HERS): LearnedRecord {
    const old = this.need(id)
    if (old.trial || (by.by !== 'owner' && !this.active(old))) throw new Error('Review this lesson in Memory first.')
    const rule = tidy(input.rule, 400)
    if (rule.length < 3) throw new Error('Enter the task for Nyx.')
    this.check('rule', `${rule}\n${input.fits ?? ''}\n${input.quote ?? ''}`)
    const provenance = by.by === 'nyx' && input.sessionId ? { sessionId: input.sessionId } : {}
    const validUntil = input.validUntil === undefined && input.from === old.from ? {} : this.expiry(input, Date.now())
    this.write(id, { ...stateOf(old), ...provenance, ...validUntil, rule, from: input.from, quote: tidy(input.quote ?? '', 300), fits: tidy(input.fits ?? '', 120), isOn: true }, by)
    return this.need(id)
  }

  /** The owner takes a rule back, or wants it again. */
  switch(id: string, isOn: boolean, by: Change = HERS): boolean {
    const old = this.get(id)
    if (old?.trial || (isOn && old?.validUntil !== undefined && old.validUntil <= Date.now())) throw new Error('Review this lesson in Memory first.')
    // It keeps its place in the list, so the owner finds it where it was.
    if (old !== undefined) this.write(id, { ...stateOf(old), isOn }, by, { created: old.createdAt, updated: old.updatedAt })
    return old !== undefined
  }

  /** What a rule was before, the newest first. */
  earlier(id: string): Version<LearnedState>[] { return this.versions.earlier(id, this.stateNow(id)) }
  /** One that was taken back is only for the owner to want again, because she took it back for them. */
  isHersToTakeBack(id: string, n: number): boolean { return this.active(this.get(id)) && this.versions.isHersToTakeBack(id, n, this.stateNow(id)) }
  private stateNow(id: string): LearnedState | undefined { const now = this.get(id); return now === undefined ? undefined : stateOf(now) }
  bringBack(id: string, n: number, by: Change): LearnedRecord {
    this.need(id)
    const prior = this.versions.need(id, n)
    if (prior.trial || this.need(id).trial) throw new Error('A trial cannot be restored from history.')
    this.write(id, { ...prior, isOn: true }, by)
    return this.need(id)
  }
  /** Nothing of the text of one earlier version stays. What it says now stays. */
  forgetVersion(id: string, n: number): string {
    const { rule } = this.versions.need(id, n)
    this.versions.emptySome(id, state => state.rule === rule)
    if (!this.db.isTransaction) leaveNothing(this.db)
    return rule
  }
  /** What she changed last, and what it was before. */
  latestChanges(limit: number): ReturnType<VersionLog<LearnedState>['hers']> { return this.versions.hers(limit).filter(({ state }) => state?.isOn === true) }
  tidy(now: number): string[] { return this.versions.tidy(now) }

  // ── Its file ───────────────────────────────────────────────────────────────

  ids(): string[] { return (this.db.prepare('SELECT id FROM learned').all() as { id: string }[]).map(({ id }) => id) }
  now(id: string): Standing<LearnedState> | undefined {
    const now = this.get(id)
    return now === undefined ? undefined : { state: stateOf({ ...now, rule: tidy(now.rule, 400), quote: tidy(now.quote, 300).trim(), fits: tidy(now.fits, 120).trim() }), created: now.createdAt, updated: now.updatedAt }
  }
  page({ kind, rule, from, quote, fits, sessionId, isOn, scope, trial, validUntil }: LearnedState): Page {
    return { folder: `${folderOfScope(scope ?? 'shared')}rules${isOn ? '' : '/taken-back'}`, name: rule, head: { kind: kind === 'offer' ? 'offer' : undefined, for: fits, 'learned-from': from, quote, chat: sessionId, trial, until: showTime(validUntil) }, text: rule }
  }
  read(head: Readonly<Record<string, string>>, text: string, folder: string, before: LearnedState | undefined): LearnedState {
    const rule = tidy(text, 100_000)
    if (rule.length < 3 || rule.length > 400) throw new Error('A rule is one sentence with at most 400 characters.')
    const old = Object.keys(head).length === 0 ? before : undefined
    const place = readFolder(folder)
    const from = LEARNED_FROM.find(name => name === (head['learned-from'] ?? old?.from)) ?? 'written'
    const state = { kind: (head.kind ?? old?.kind) === 'offer' ? 'offer' as const : 'rule' as const, rule, from, quote: tidy(head.quote ?? old?.quote ?? '', 300).trim(), fits: tidy(head.for ?? old?.fits ?? '', 120).trim(), sessionId: head.chat ?? old?.sessionId ?? '', isOn: !place.rest.includes('taken-back') }
    this.check('rule', `${state.rule}\n${state.fits}\n${state.quote}`)
    const validUntil = readTime(head.until) ?? old?.validUntil
    if (validUntil !== undefined && !isTime(validUntil)) throw new Error('Invalid validity period.')
    const trial = head.trial ?? old?.trial
    if (trial !== undefined && !STAGES.some(name => trial === name)) throw new Error('Invalid lesson state.')
    return { ...state, ...(trial ? { trial: trial as Trial, isOn: false } : {}), ...(validUntil ? { validUntil } : {}), ...(place.scope === 'shared' ? {} : { scope: toScope(place.scope) }) }
  }
  line({ rule, fits }: LearnedState): string { return firstWords(fits === '' ? rule : `${rule} (for ${fits})`) }
  /** A rule is never deleted, only taken back, so that she doesn't learn it again. The same when somebody deletes its file. */
  put(id: string, state: LearnedState | undefined, change: Change, times?: Times): void {
    const now = this.get(id)
    // A restored file can describe a trial, but only the live approval in the database can authorize it.
    if (state && (state.trial || now?.trial)) {
      const preserved = state.trial && state.trial === now?.trial && state.validUntil === now.validUntil
        && state.scope === now.scope && state.rule === now.rule && state.fits === now.fits
        && state.quote === now.quote && state.sessionId === now.sessionId && state.from === now.from
      const trial = state.trial === 'declined' || now?.trial === 'declined' ? 'declined' : preserved ? state.trial : 'proposal'
      this.write(id, { ...state, trial: trial ?? 'proposal', isOn: false }, change, times)
    } else if (state !== undefined) this.write(id, state, change, times)
    else if (now?.trial) this.write(id, { ...stateOf(now), trial: 'declined', isOn: false }, change)
    else if (now?.isOn === true) this.write(id, { ...stateOf(now), isOn: false }, change)
  }

  private write(id: string, { scope, ...rest }: LearnedState, by: Change, times: Times = { created: Date.now(), updated: Date.now() }): void {
    const state: LearnedState = scope === undefined || scope === 'shared' ? rest : { ...rest, scope }
    this.files.at(() => {
      this.files.notice(id)
      const before = this.get(id)
      this.db.prepare(`
        INSERT INTO learned (id, kind, rule, learned_from, quote, fits, session_id, scope, is_on, created_at, updated_at, trial, valid_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET rule = excluded.rule, learned_from = excluded.learned_from, quote = excluded.quote, fits = excluded.fits,
          session_id = excluded.session_id, scope = excluded.scope, is_on = excluded.is_on, updated_at = excluded.updated_at, trial = excluded.trial, valid_until = excluded.valid_until,
          trial_chat = '', trial_message = 0, trial_revision = 0, trial_run = ''
      `).run(id, state.kind, state.rule, state.from, state.quote, state.fits, state.sessionId, state.scope ?? 'shared', state.isOn ? 1 : 0, times.created, times.updated, state.trial ?? '', state.validUntil ?? 0)
      this.versions.note(id, before === undefined ? undefined : stateOf(before), state, by)
      this.files.touch(id, by)
    })
  }

  noteUse(ids: readonly string[]): void {
    const note = this.db.prepare('UPDATE learned SET uses = uses + 1, last_used_at = ? WHERE id = ?')
    for (const id of ids) note.run(Date.now(), id)
  }

  private need(id: string): LearnedRecord {
    const record = this.get(id)
    if (record === undefined) throw new Error('That rule is gone.')
    return record
  }
}

/** Whether two say the same: most of their words are the same, and they are for the same kind of job. */
function isLike(one: Pick<LearnedRecord, 'rule' | 'fits'>, other: Pick<LearnedRecord, 'rule' | 'fits'>, least: number): boolean {
  const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  if (plain(one.fits) !== plain(other.fits)) return false
  if (plain(one.rule) === plain(other.rule)) return true
  const [words, known] = [keywords(one.rule), keywords(other.rule)]
  const shared = [...words].filter(word => known.has(word)).length
  return shared >= 2 && shared / new Set([...words, ...known]).size >= least
}
