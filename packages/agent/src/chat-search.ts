/**
 * Finds what was said in earlier chats, the best match first, and says which conversations may be looked at from where.
 * @module @nyx-os/agent/chat-search
 */

import type { DatabaseSync } from 'node:sqlite'

export interface ChatHit {
  readonly sessionId: string
  readonly messageId: number
  readonly snippet: string
}

/** What a conversation may look at. */
export interface Reach {
  /** The conversations that belong to the same work: these, and everything that began in them. */
  readonly work: readonly string[]
  /** The chats with the owner too. Not where only some tools are allowed. */
  readonly chats: boolean
  /** Only an authenticated owner search can read every bot transcript. */
  readonly owner?: true
  /** Exact bot conversations. Their delegated threads may belong to another bot. */
  readonly exact?: readonly string[]
  /** The message that is being answered. It holds the words that are looked for, and says nothing new. */
  readonly asked?: number
}

const HERS = ['tm', 'grp', 'mission', 'goal', 'event', 'job']
/** Not one of those where she works by herself. */
export const IN_A_CHAT = [...HERS.map(start => `${start}:*`), '*:sub:*'].map(start => `session_id NOT GLOB '${start}'`).join(' AND ')
const isChat = (sessionId: string): boolean => !HERS.some(start => sessionId.startsWith(`${start}:`)) && !sessionId.includes(':sub:')

// Anonymous delegates add one segment per :sub:. Named handoffs add two, so
// the caller can read the returned answer in its own chat but not the other
// bot's private steps. Use the same predicate for FTS, direct IDs and job links.
export function withinWork(root: string, id: string): boolean {
  if (id === root) return true
  if (!id.startsWith(root + ':')) return false
  let tail = id.slice(root.length)
  if (/^goal:[^:]+$/.test(root)) tail = tail.replace(/^:(?:turn|check):[0-9]+(?=:|$)/, '')
  if (/^event:[^:]+$/.test(root)) tail = tail.replace(/^:[0-9]+(?=:|$)/, '')
  return /^(?::sub:[^:]+)*$/.test(tail)
}

export const reaches = ({ work, chats, exact, owner }: Reach, sessionId: string): boolean =>
  exact?.includes(sessionId) === true || (chats && isChat(sessionId) && (owner === true || !sessionId.startsWith('app-with-'))) || work.some(root => withinWork(root, sessionId))

/** Words that stand in nearly every message, so they say nothing about what is looked for. */
const FILLERS = new Set('a an the this that these those and or but of to in on at for from with by about as is are was were be been am do does did have has had can could will would shall should may might i me my you your we us our he him his she her it its they them their what which who when where why how there here then than so if not no yes just please tell say said'.split(' '))
const MOST_WORDS = 16
/** Chinese, Japanese and Korean are written without spaces, so the index holds whole sentences as one word. */
const SIGNS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu

export function searchChats(db: DatabaseSync, query: string, limit: number, { work, chats, exact, owner, asked = 0 }: Reach): ChatHit[] {
  const most = Math.max(1, Math.min(50, limit))
  const visible = owner ? IN_A_CHAT : IN_A_CHAT + " AND session_id NOT GLOB 'app-with-*'"
  const places = [...(chats ? [`(${visible})`] : []), ...work.map(() => 'nyx_work_contains(?, session_id)')]
  if (exact?.length) places.push('session_id IN (SELECT value FROM json_each(?))')
  if (places.length === 0) return []
  // What an earlier search brought is only a copy.
  const where = `(${places.join(' OR ')}) AND message_id <> ? AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = message_id AND tool_name IN ('memory_recall', 'session_recall'))`
  const about = [...work, ...(exact?.length ? [JSON.stringify(exact)] : []), asked]
  const all = [...new Set(query.replace(SIGNS, ' ').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])]
  const telling = all.filter(word => !FILLERS.has(word))
  const words = (telling.length > 0 ? telling : all).slice(0, MOST_WORDS).map(word => `"${word}"`)
  const pairs = [...new Set((query.match(SIGNS) ?? []).flatMap((run) => {
    const signs = [...run]
    return signs.length === 1 ? signs : signs.slice(1).map((sign, index) => `${signs[index]}${sign}`)
  }))].slice(0, MOST_WORDS)

  const matches = words.length > 1 ? [words.join(' AND '), words.join(' OR ')] : words
  const found: ChatHit[] = []
  const seen = new Set<number>()
  function add(hits: readonly ChatHit[]): boolean {
    for (const hit of hits) {
      if (seen.has(hit.messageId)) continue
      seen.add(hit.messageId)
      found.push(hit)
      if (found.length === most) return true
    }
    return false
  }

  // Intersect before either single-script limit, trying all words before any word.
  if (pairs.length) {
    for (const match of matches) {
      if (add(searchSigns(db, pairs, most, `messages_fts MATCH ? AND ${where}`, [match, ...about]))) return found
    }
    if (add(searchSigns(db, pairs, most, where, about))) return found
  }

  if (!matches.length) return found
  const search = db.prepare(`
    SELECT session_id AS sessionId, message_id AS messageId, snippet(messages_fts, 0, '[', ']', '...', 18) AS snippet
    FROM messages_fts WHERE messages_fts MATCH ? AND ${where} ORDER BY rank, message_id DESC LIMIT ?
  `)
  for (const match of matches) {
    const hits = search.all(match, ...about, most).map(row => ({ ...row }) as unknown as ChatHit)
    if (add(hits)) break
  }
  return found
}

/** The message that holds the most pairs of signs comes first. */
function searchSigns(db: DatabaseSync, pairs: readonly string[], most: number, where: string, about: readonly (string | number)[]): ChatHit[] {
  const rows = db.prepare(`
    SELECT session_id AS sessionId, message_id AS messageId, content, ${pairs.map(() => '(instr(content, ?) > 0)').join(' + ')} AS fit
    FROM messages_fts WHERE fit > 0 AND ${where} ORDER BY fit DESC, message_id DESC LIMIT ?
  `).all(...pairs, ...about, most) as unknown as { sessionId: string, messageId: number, content: string }[]
  return rows.map(({ sessionId, messageId, content }) => {
    const pair = pairs.find(item => content.includes(item)) ?? ''
    const at = content.indexOf(pair)
    return { sessionId, messageId, snippet: `${at > 20 ? '...' : ''}${content.slice(Math.max(0, at - 20), at)}[${pair}]${content.slice(at + pair.length, at + 50)}${content.length > at + 50 ? '...' : ''}`.toWellFormed() }
  })
}
