/**
 * The abilities that come with the agent itself. All others stand in the packages that bring them.
 * @module @nyx-os/agent/own-abilities
 */

import { Slot, readSlotOrder, type Ability } from '@nyx-os/kernel'
import { READER_SLOT, SEARCH_SLOT, type PageReader, type SearchMaker } from '@nyx-os/slots'
import type { AgentParts } from './parts.ts'

export interface WebSlots {
  readonly search: Slot<SearchMaker>
  readonly reader: Slot<PageReader>
}

export function createWebSlots(parts: AgentParts): WebSlots {
  const about = (id: string) => ({ id, secret: (name: string) => parts.secret(name), order: () => readSlotOrder(parts.settings, id) })
  return { search: new Slot<SearchMaker>(about(SEARCH_SLOT)), reader: new Slot<PageReader>(about(READER_SLOT)) }
}

export const ownAbilities = ({ search, reader }: WebSlots): readonly Ability[] => [
  { id: 'web', order: 10, name: 'Searching the web', about: 'Finds pages on the web and reads them.', tools: /^web_/, slots: [search, reader] },
  { id: 'browser', order: 20, name: 'Her browser', about: 'Uses websites with mouse and keyboard: forms, sign-ins, shops, maps and web apps.', tools: /^browser$/ },
  { id: 'workspace', order: 30, name: 'Files and programs', about: 'Works with files, runs programs, reads data and uses Git, in a workspace of her own.', tools: /^(?:fs_|bash_|process_|data_|git_|attached_|file_)/, isFixed: true },
  { id: 'library', order: 70, name: 'Pages and trackers', about: 'Makes pages, tables and lists that stay in your library.', tools: /^(?:artifact_|tracker_|library_)/ },
  { id: 'plans', order: 80, name: 'Plans and reminders', about: 'Reminds you, and does a job at its time or when a mail comes.', tools: /^schedule_/ },
  { id: 'helpers', order: 90, name: 'Helpers', about: 'Gives parts of a job to helpers that work beside her.', tools: /^(?:subagent_|teammate_)/ },
  { id: 'skills', order: 100, name: 'Skills', about: 'Remembers how a kind of job is done well, and does it the same way again.', tools: /^skill_/ },
  { id: 'server', order: 160, name: 'The server', about: 'Looks after the server that she runs on.', tools: /^(?:server_|pulse_status$)/ },
  { id: 'safety', order: 190, name: 'Safety and saved keys', about: 'Finds her own tools, and knows which keys are saved and what waits for you.', tools: /^(?:tool_search$|vault_|sentinel_)/, isFixed: true },
]
