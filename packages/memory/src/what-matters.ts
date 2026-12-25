/**
 * Which memories belong to a message, so that she thinks of them without having to look.
 *
 * It goes by words that both share. A word that stands in many memories says little, a rare one says a lot. Being
 * strict matters more than finding everything: a memory that doesn't fit costs money and distracts her, and she can
 * still look for more with `memory_recall`.
 * @module @nyx-os/memory/what-matters
 */

import type { MemoryRecord } from './types.ts'

const FILLER = new Set(('about after again also always another because been before being below between both came come could does doing done down during each else even ever every '
  + 'from give goes going good have having hello here hers hey him his how into just keep know last least less like little long look made make many maybe mine more most much must need '
  + 'never next nice only other ours over owner owners please really said same says should show some something soon still such sure take tell than thank thanks that the their them then there these they thing things '
  + 'think this those today tomorrow told tonight under until upon very want wants week were what when where which while whom whose will with without would year yesterday your yours nyx can you for and are not but all any day '
  + 'has had did got get let use was who why way yes one two out off now new old too its our she her').split(' '))

/** Words in their plain form, and pairs of characters for scripts that write without spaces. */
export function keywords(text: string): Set<string> {
  const out = new Set<string>()
  for (const [word] of text.normalize('NFKC').toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(word)) {
      const chars = [...word]
      for (let i = 0; i < chars.length - 1; i += 1) out.add(`${chars[i]}${chars[i + 1]}`)
      continue
    }
    if (word.length < 3 || FILLER.has(word)) continue
    // "Birthdays" finds "birthday", "travelling" finds "travel", and "invoices" finds "invoice".
    const plain = word
      .replace(/(?<=x|ch|sh|ss)es$/, '')
      .replace(/(?<=\p{L}{4})(?:ling|ing|ies|ed|es)$/u, '')
      .replace(/(?<=\p{L}{3})(?<!s)s$/u, '')
      .replace(/(?<=\p{L}{4})e$/u, '')
    out.add(plain)
  }
  return out
}

export function pickWhatMatters<Known extends Pick<MemoryRecord, 'content' | 'tags' | 'importance' | 'updatedAt'>>(message: string, memories: readonly Known[], limit: number = 6): Known[] {
  const asked = keywords(message.slice(0, 4000))
  if (asked.size === 0 || memories.length === 0) return []
  const known = memories.map(memory => ({ memory, words: keywords(`${memory.content} ${memory.tags.join(' ')}`) }))
  const spread = new Map<string, number>()
  for (const { words } of known) for (const word of words) if (asked.has(word)) spread.set(word, (spread.get(word) ?? 0) + 1)
  // A word in every second memory is worth next to nothing. With only a few memories each word still counts.
  const worth = (word: string): number => Math.log(1 + Math.max(known.length, 12) / (spread.get(word) ?? 1))
  return known
    .map(({ memory, words }) => {
      const shared = [...words].filter(word => asked.has(word))
      return { memory, score: shared.reduce((total, word) => total + worth(word), 0) + memory.importance * 0.05 }
    })
    .filter(({ score }) => score >= 1.9)
    .sort((a, b) => b.score - a.score || b.memory.updatedAt - a.memory.updatedAt)
    .slice(0, limit)
    .map(item => item.memory)
}
