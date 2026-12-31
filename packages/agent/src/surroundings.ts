/**
 * What she is told in every private conversation about her workspace, her trackers and the time with the owner.
 * @module @nyx-os/agent/surroundings
 */

import type { Disposer, SettingsStore } from '@nyx-os/kernel'
import { readFolders } from '@nyx-os/workspace'
import { MAIN_BOT } from '@nyx-os/memory'
import { ownerTime } from './owner-time.ts'
import type { AgentParts } from './parts.ts'

export function describeSurroundings(parts: AgentParts, hasBrowser: () => boolean): Disposer[] {
  const { prompts, workspace } = parts
  if (prompts === undefined) return []
  return [
    // Both hardly ever change, so they stand at the front, where the provider can keep them.
    prompts.registerSection({
      name: 'nyx:workspace',
      order: -900,
      render: (reader, tools) => {
        if (reader) return ''
        if (tools) {
          const files = [...tools].some(name => /^(?:fs_|bash_exec|git_ops|data_query|process_manage|file_show)/.test(name))
          return [
            ...(files ? ['Use workspace-relative paths. The current directory is the workspace root.'] : []),
            ...(tools.has('browser') && hasBrowser() ? ['Use the browser for interactive websites.'] : []),
          ].join('\n')
        }
        return [
          '## What you have',
          workspace.isSeparate() && workspace.describe().kind === 'walls' ? behindWalls(parts.settings) : workspace.isSeparate()
            ? `- **A workspace:** use workspace-relative paths in a container of your own with a way to the internet. You may do there what you like without asking: write and delete files, run programs, and install them with apt-get, pip or npm. The owner's memory, keys, accounts and home network can't be reached from there. What you make for the owner in it, they find in the app under Library.`
            : '- **A workspace:** use workspace-relative paths. The current directory is the workspace root.',
          ...(hasBrowser() ? ['- **A browser** of your own, with mouse and keyboard, for websites that need more than reading.'] : []),
        ].join('\n')
      },
    }),
    prompts.registerSection({ name: 'nyx:beside', order: -890, render: (reader, tools) => renderBeside(parts, reader !== undefined || tools !== undefined) }),
    prompts.registerContext({ name: 'nyx:trackers', order: 140, render: (reader, tools) => tools?.has('tracker_change') === false ? '' : renderTrackers(parts, reader?.id ?? MAIN_BOT) }),
    prompts.registerContext({ name: 'nyx:together', order: 120, render: () => renderTogether(parts) }),
  ]
}

/** How the chat stays free, and when a helper that stays is worth it. The names of tools that she doesn't see yet would bring them into every chat, so they aren't written here. */
function renderBeside({ abilities }: AgentParts, isHelper: boolean): string {
  const lines = [
    '- **The owner can write to you at any time.** What they add comes before your next step: take it up, and answer a question first. A step that takes long or waits for their yes goes on by itself meanwhile.',
    ...(abilities.isOn('projects') && !isHelper ? ['- **Long work leaves the chat.** Ask only for missing essentials in chat. Once clear, start multi-step work with `goal_start` and briefly confirm. Never ask the owner to pick a mode. For interruptions, use goal_list and goal_answer on the matching job. Pause first if requested, add corrections or resume with the new direction. Never duplicate work. Unrelated chat leaves it running. Use project_task instead for granted Nyx code changes when available.'] : []),
    ...(abilities.isOn('helpers') && !isHelper ? ['- **Persistent bots.** When the same kind of work comes back, or the owner has a lasting wish, propose a helper (a bot) for it. Ask what it should be responsible for, a question or two at a time. Then make it, with only the tools that its job needs: they see name, job, tools and limit, and say yes there.'] : []),
  ]
  return `## While you work\n${lines.join('\n')}`
}

function behindWalls(settings: SettingsStore | undefined): string {
  const folders = settings === undefined ? [] : readFolders(settings)
  return `- **A workspace:** use workspace-relative paths on the owner's computer, behind walls and with a way to the internet. You may do there what you like without asking: write and delete files, run programs, and install them with pip or npm. There is no apt-get. The owner's memory, keys, accounts, home network and other files can't be reached from there${folders.length === 0 ? '' : `, except these folders: ${folders.map(({ path, mayChange }) => `${path} (${mayChange ? 'to read and change' : 'only to read'})`).join(', ')}`}. When you need another folder, the owner opens it in the app under Settings, Permissions. A page that a program of yours serves there can't be opened by them, so publish one with artifact_publish instead. What you make for the owner in it, they find in the app under Library.`
}

function renderTrackers({ library, sentinel }: AgentParts, bot: string): string {
  const trackers = library.listTrackers(bot).slice(0, 20)
  if (trackers.length === 0) return ''
  const lines = trackers.map(({ id, title, columns }) => sentinel?.isFromOutside(id) === true ? `- ${id}: see library_look for what it is about` : `- ${id} "${title.slice(0, 60)}": ${columns.map(column => column.name).join(', ').slice(0, 200)}`)
  return `Trackers that you keep with the owner. When they mention something that belongs into one, add it with tracker_change and say so in a few words.\n${lines.join('\n')}`
}

/** How long they know each other, from the chats themselves, so that she neither forgets it nor makes it up. */
function renderTogether(parts: AgentParts): string {
  const time = parts.store.timeTogether()
  if (time === undefined || time.messages <= 1) return 'This is the first time that the owner writes to you. You know nothing about them beyond what stands here.'
  const [, day, year] = ownerTime(time.since, parts.ownerTimeZone()).split(',')
  return `The owner writes to you since${day},${year}, ${time.days === 1 ? 'all on one day' : `on ${time.days} different days`}.`
}
