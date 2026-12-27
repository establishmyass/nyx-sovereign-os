/**
 * Names that nobody chose. The first versions called every owner "darling", and copied that word into the settings of the
 * server. It goes where it still stands beside one of the old characters, and once where it came from that setting. Every
 * other title is one that somebody chose, and stays.
 * @module @nyx-os/memory/names
 */

import type { DatabaseSync } from 'node:sqlite'
import type { MemoryFiles } from './files.ts'

const NOBODY_CHOSE = /^(?:亲爱的|darling)$/i
/** The setting of the server for a title, without a word that only an older version put there. */
export const chosenTitle = (setting: string | undefined): string => NOBODY_CHOSE.test(setting?.trim() ?? '') ? '' : setting?.trim() ?? ''

/** @param setting the title in the settings of the server, as it stands there */
export function settleNames(db: DatabaseSync, files: MemoryFiles, setting: string | undefined): void {
  const row = db.prepare("SELECT owner_title AS title, archetype FROM persona_profile WHERE id = 'default'").get() as { title: string, archetype: string } | undefined
  const hasCharacter = !/^(?:none)?$/i.test(row?.archetype.trim() ?? '')
  const isSettled = files.note('names') === 'settled'
  if (isSettled && !hasCharacter) return
  files.at(() => {
    if (row !== undefined && NOBODY_CHOSE.test(row.title.trim()) && (hasCharacter || row.title.trim() === setting?.trim())) db.exec("UPDATE persona_profile SET owner_title = '' WHERE id = 'default'")
    // Without a character there is nothing left to settle, so a title that is typed from now on is never looked at again.
    db.exec("UPDATE persona_profile SET archetype = 'none'")
    // The command line doesn't know the setting, so the question stays open for the next start.
    if (setting !== undefined) files.setNote('names', 'settled')
  })
}
