/**
 * Memory visibility. Existing unscoped records keep their historic shared audience.
 * @module @nyx-os/memory/scopes
 */

import { MemoryValidationError } from './errors.ts'

export type MemoryScope = 'shared' | `private:${string}` | `team:${string}`

/** Nyx herself. Her helpers go by their ids. */
export const MAIN_BOT = 'primary'

/** New assistant observations are local to the bot that heard them. Legacy parsing stays unchanged. */
export const privateTo = (bot: string = MAIN_BOT): MemoryScope => toScope(`private:${bot}`)

const SCOPE = /^(?:shared|private:[\w-]{1,64}|team:[\w-]{1,64}(?:\+[\w-]{1,64})*)$/

/** One way to write each scope, whatever order the names came in. */
export function toScope(value: string | undefined): MemoryScope {
  const text = value?.trim() || 'shared'
  if (!SCOPE.test(text)) throw new MemoryValidationError('Say who knows it: shared, private:<helper> or team:<helper>+<helper>.')
  if (!text.startsWith('team:')) return text as MemoryScope
  const members = [...new Set(text.slice(5).split('+'))].sort()
  return members.length === 1 ? `private:${members[0]}` : `team:${members.join('+')}`
}

/** Who a scope names. Nobody for one that is for all. */
export const membersOf = (scope: MemoryScope): string[] => scope === 'shared' ? [] : scope.slice(scope.indexOf(':') + 1).split('+')

/** Whether a bot knows it. Without a bot it is the owner who looks, and nothing is hidden from them. */
export const canSee = (scope: MemoryScope, bot: string | undefined): boolean => bot === undefined || scope === 'shared' || membersOf(scope).includes(bot)

/** The same as a condition for a query. */
export function seenBy(bot: string | undefined, column: string = 'scope'): { readonly sql: string, readonly params: string[] } {
  if (bot === undefined) return { sql: '1', params: [] }
  return { sql: `(${column} = 'shared' OR instr('+' || substr(${column}, instr(${column}, ':') + 1) || '+', ?) > 0)`, params: [`+${bot}+`] }
}

/** The folder of a scope, with a slash behind it. */
export const folderOfScope = (scope: MemoryScope): string => scope === 'shared' ? '' : scope.startsWith('team:') ? `teams/${scope.slice(5)}/` : `bots/${scope.slice(8)}/`

/** What a folder says: who knows what is in it, and what is left of its path. */
export function readFolder(folder: string): { readonly scope: MemoryScope, readonly rest: string[] } {
  const [first = '', second = '', ...rest] = folder.split('/').filter(Boolean)
  const scope = first === 'bots' ? `private:${second}` : first === 'teams' ? `team:${second}` : 'shared'
  return scope === 'shared' ? { scope, rest: [first, second, ...rest].filter(Boolean) } : { scope: toScope(scope), rest }
}
