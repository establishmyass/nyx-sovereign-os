/**
 * How she makes pages, keeps trackers and shares them.
 * @module @nyx-os/agent/weapons/library-tools
 */

import { relative, resolve } from 'node:path'
import { MAIN_BOT } from '@nyx-os/memory'
import { defineTool, helperOfChat, type NyxTool, type NyxToolCallContext } from '@nyx-os/kernel'
import { COLUMN_TYPES, PAGE_KINDS, type ArtifactKind, type LibraryStore } from '../library.ts'
import { around, type OpenFile } from '@nyx-os/workspace'

export interface LibraryToolContext {
  readonly library: LibraryStore
  readonly secret: () => string
  /** The address that others can reach, if there is one. */
  readonly address: () => string | undefined
  readonly showTime: (at: number) => string
  /** The workspace, for showing a file from there. */
  readonly workspace: () => { readonly root: string, open(path: string): Promise<OpenFile | undefined> }
  /** Something changed, so an open screen should look again. */
  readonly changed: (id: string) => void
}

const list = (value: unknown): readonly unknown[] | undefined => {
  if (Array.isArray(value)) return value
  // Some models write a list as text.
  if (typeof value === 'string' && value.trim().startsWith('[')) return JSON.parse(value) as unknown[]
  return undefined
}
const COLUMNS_HINT = `[{"name", "type": ${COLUMN_TYPES.map(type => `"${type}"`).join('|')}, "unit": "$" or "km", "options": [for choice], "total": "sum"|"average"|"last", "goal": number}]. A date with a number draws a chart.`

export function createLibraryTools(ctx: LibraryToolContext): NyxTool[] {
  const { library } = ctx
  type Caller = Pick<NyxToolCallContext, 'sessionId' | 'helperId'>
  const owner = (ctx?: Caller): string => ctx?.helperId ?? helperOfChat(ctx?.sessionId ?? '') ?? MAIN_BOT
  // Before previews, sharing questions and permission checks. Repeat in every operation.
  const missing = (args?: Readonly<Record<string, unknown>>, caller?: Caller): string | undefined => {
    const id = String(args?.id ?? '').trim()
    if (!id) return undefined
    const bot = owner(caller)
    if (!library.getTracker(id, bot) && !library.getPage(id, bot)) return 'This item is unavailable.'
    return undefined
  }
  const linkOf = (id: string): string => `/library?open=${id}`
  /** Changing something that others can open puts it before their eyes at once. */
  const seenByOthers = (args: Readonly<Record<string, unknown>>): string | undefined => {
    const id = String(args.id ?? '')
    const isOpen = (item: string): boolean => library.shareOf(item).until * 1000 > Date.now()
    const shown = isOpen(id) ? [id] : library.listPages().filter(page => page.uses.includes(id) && isOpen(page.id)).map(page => page.id)
    return shown[0] === undefined ? undefined : `Everybody who has the link to "${titleOf(shown[0])}" sees this change at once.`
  }
  const titleOf = (id: string): string => library.getPage(id)?.title ?? library.getTracker(id)?.title ?? id
  const whole = (id: string, bot: string): Record<string, unknown> => {
    const tracker = library.getTracker(id, bot)
    if (tracker !== undefined) return { id, title: tracker.title, columns: tracker.columns, rows: library.rowsOf(id, bot).slice(-500), ...(tracker.rowCount > 500 ? { note: `Only the last 500 of ${tracker.rowCount} rows.` } : {}) }
    const page = library.getPage(id, bot)
    if (page === undefined) throw new Error(`There is nothing "${id}" in the library.`)
    return { id, title: page.title, kind: page.kind, uses: page.uses, content: library.readPage(page).slice(0, 100_000) }
  }
  return [
    defineTool({
      name: 'artifact_publish',
      description: 'Make a page in the owner\'s library, or change one: a report, dashboard, slides, diagram or table. Use it for something to look at, print or keep. To change a page give its `id` with either the whole new `content` or `find` and `replace`. For lists and numbers that grow over time use `tracker_make`. Only the owner sees it; `library_share` makes a link for others.',
      parameters: {
        title: { type: 'string', description: 'Needed for a new page.' },
        kind: { type: 'string', enum: PAGE_KINDS, description: 'Needed for a new page. A part of HTML without <html> gets a clean style for phones, light and dark. Nothing loads from the internet, so put all styles, scripts and pictures (data:) inside.' },
        content: { type: 'string', description: 'The whole page.' },
        id: { type: 'string', description: 'The page to change, from library_look.' },
        find: { type: 'string', description: 'Text that stands in the page exactly once.' },
        replace: { type: 'string' },
        edits: { type: 'array', items: { type: 'object' }, description: 'For multiple corrections use one ordered list of {find, replace} with the page id. Each find must be unique. All edits save together or none do.' },
        uses: { type: 'array', items: { type: 'string' }, description: 'Ids of trackers that an HTML page shows. Their rows are always fresh in window.nyx.trackers["Title"].rows, a list of {"Column": value}.' },
      },
      missing, seenByOthers,
      execute: (args, caller) => {
        const bot = owner(caller)
        const id = String(args.id ?? '').trim()
        const uses = list(args.uses)?.map(String)
        let now: string | undefined
        const title = typeof args.title === 'string' ? args.title : undefined
        let content = typeof args.content === 'string' && args.content !== '' ? args.content : undefined
        if (args.edits !== undefined && (!id || args.find !== undefined || args.replace !== undefined || args.content !== undefined)) {
          throw new Error('Use edits with an existing page id, without content or a separate find/replace.')
        }
        if (id === '') {
          const { id: made } = library.addPage({ title: title ?? '', kind: String(args.kind ?? '') as ArtifactKind, content: content ?? '', ...(uses === undefined ? {} : { uses }) }, bot)
          ctx.changed(made)
          return { id: made, link: linkOf(made), say: 'The owner sees it as a card below your answer, and in the Library. Say in a line what it holds. Don\'t repeat it.' }
        }
        const page = library.getPage(id, bot)
        if (page === undefined) throw new Error(`There is no page "${id}". Look with library_look.`)
        if (args.edits !== undefined) {
          const edits = list(args.edits)
          if (!edits?.length) throw new Error('Give the corrections in edits.')
          let text = library.readPage(page)
          for (const [i, edit] of edits.entries()) {
            const item = edit as {find?: unknown, replace?: unknown} | null
            if (!item || typeof item.find !== 'string' || !item.find || typeof item.replace !== 'string') {
              throw new Error('Edit ' + (i + 1) + ' needs non-empty find and a replacement string. Nothing saved.')
            }
            const start = text.indexOf(item.find)
            if (start < 0 || text.indexOf(item.find, start + 1) !== -1) {
              throw new Error('Edit ' + (i + 1) + ' must match exactly once. Nothing saved.')
            }
            text = text.slice(0, start) + item.replace + text.slice(start + item.find.length)
          }
          content = text
        }
        if (content === undefined && typeof args.find === 'string' && args.find !== '') {
          const old = library.readPage(page)
          const parts = old.split(args.find)
          if (parts.length !== 2) throw new Error(parts.length === 1 ? 'That text isn\'t in the page.' : `That text is in the page ${parts.length - 1} times. Take a longer piece.`)
          content = parts.join(String(args.replace ?? ''))
          now = around(content, (parts[0] ?? '').length, String(args.replace ?? '').length)
        }
        const next = library.changePage(id, { ...(title === undefined ? {} : { title }), ...(content === undefined ? {} : { content }), ...(uses === undefined ? {} : { uses }) }, bot)
        ctx.changed(id)
        return { id, link: linkOf(id), version: next.version, ...(now === undefined ? {} : { now }) }
      },
    }),
    defineTool({
      name: 'tracker_make',
      description: 'Start a list that you and the owner keep together, such as habits, spending, workouts, books, a packing list or applications. The owner can tick, add and change rows in the app. Choose few columns.',
      parameters: {
        title: { type: 'string', required: true },
        columns: { type: 'array', required: true, items: { type: 'object' }, description: COLUMNS_HINT },
        rows: { type: 'array', items: { type: 'object' }, description: 'The first rows, each like {"Column": value}. Days like 2026-12-24.' },
      },
      execute: (args, caller) => {
        const { id, rowCount } = library.addTracker({ title: String(args.title ?? ''), columns: list(args.columns) ?? [], rows: list(args.rows) ?? [] }, owner(caller))
        ctx.changed(id)
        return { id, link: linkOf(id), rows: rowCount, say: 'The owner sees it as a card below your answer, and in the Library.' }
      },
    }),
    defineTool({
      name: 'tracker_change',
      description: 'Add, change or remove rows of a tracker, or change its columns. When the owner mentions something that belongs into one of their trackers, add it there. See the rows with library_look first when you change or remove some.',
      parameters: {
        id: { type: 'string', required: true, description: 'From library_look.' },
        add: { type: 'array', items: { type: 'object' }, description: 'New rows, each like {"Column": value}.' },
        change: { type: 'array', items: { type: 'object' }, description: 'Each like {"row": 12, "values": {"Column": value}}. An empty value clears a cell.' },
        remove: { type: 'array', items: { type: 'integer' }, description: 'Numbers of rows.' },
        title: { type: 'string' },
        columns: { type: 'array', items: { type: 'object' }, description: `All columns as they should be. To rename one, add "was" with its old name. A column that is missing goes away with what it holds. ${COLUMNS_HINT}` },
        loseCells: { type: 'boolean', description: 'Only after the owner said that what stands in a column may go.' },
      },
      missing, seenByOthers,
      execute: (args, caller) => {
        const bot = owner(caller)
        const id = String(args.id ?? '')
        const [columns, add, change, remove] = [args.columns, args.add, args.change, args.remove].map(list)
        const { tracker, added, changed, removed } = library.changeTracker(id, {
          ...(typeof args.title === 'string' ? { title: args.title } : {}), ...(columns === undefined ? {} : { columns }),
          ...(add === undefined ? {} : { add }), ...(change === undefined ? {} : { change }), ...(remove === undefined ? {} : { remove }), ...(args.loseCells === true ? { loseCells: true } : {}),
        }, bot)
        ctx.changed(id)
        return { id, title: tracker.title, added, changed, removed, rows: tracker.rowCount }
      },
    }),
    defineTool({
      name: 'file_show',
      description: 'Give the owner a file from your workspace: a changed picture, a script, a table, an archive. They see it as a card below your answer, where they can open and save it. For something to read, make a page with artifact_publish instead.',
      parameters: { path: { type: 'string', required: true } },
      execute: async (args, caller) => {
        const { root } = ctx.workspace()
        const file = relative(root, resolve(root, String(args.path ?? ''))).replaceAll('\\', '/')
        const found = file.startsWith('..') ? undefined : await ctx.workspace().open(file)
        if (found === undefined) throw new Error(`There is no file "${String(args.path ?? '')}" in your workspace.`)
        try {
          if (found.size > 16*1024*1024) return {file,name:found.name,size:found.size,live:true,say:'Over 16 MiB. This link follows the workspace file. Preserve this path and use another path for edits.'}
          const chunks: Buffer[]=[]
          let size=0
          for await (const chunk of found.content as AsyncIterable<Buffer>) {
            size+=chunk.length
            if (size>found.size) throw Error('File changed during handoff.')
            chunks.push(chunk)
          }
          if (size!==found.size) throw Error('File changed during handoff.')
          const saved=library.deliver(owner(caller),file,Buffer.concat(chunks))
          return {file,name:found.name,size,...saved,say:'Saved this version for the owner in chat and Library. Confirm functionality before claiming success.'}
        } finally {found.content.destroy()}
      },
    }),
    defineTool({
      name: 'library_look',
      description: 'List the owner\'s pages and trackers in the library, or with an id read one of them. Files of your workspace are in fs_list.',
      parameters: { id: { type: 'string' } },
      missing,
      execute: (args, caller) => {
        const bot = owner(caller)
        if (typeof args.id === 'string' && args.id.trim() !== '') return whole(args.id.trim(), bot)
        return {
          trackers: library.listTrackers(bot).slice(0, 100).map(({ id, title, columns, rowCount }) => ({ id, title, columns: columns.map(column => column.name), rows: rowCount })),
          pages: library.listPages(100, bot).map(({ id, title, kind, updatedAt }) => ({ id, title, kind, changed: ctx.showTime(updatedAt) })),
        }
      },
    }),
    defineTool({
      name: 'library_share',
      description: 'Make a link to a page or tracker that anybody who has it can open, without a sign-in, until it ends. Only when the owner wants to show it to others. The owner opens their own pages without a link.',
      worksWith: () => ctx.address() ?? 'no address of the server that others can open. The owner sets one in the app under Settings, Server address',
      parameters: { id: { type: 'string', required: true, description: 'From library_look.' }, hours: { type: 'number', description: 'How long the link works. 72 without it, 720 at most.' } },
      missing,
      describe: args => `"${titleOf(String(args.id ?? ''))}"\nFor ${typeof args.hours === 'number' ? args.hours : 72} hours.${(library.getPage(String(args.id ?? ''))?.uses ?? []).map(id => `\nIt also shows "${titleOf(id)}".`).join('')}`,
      execute: (args, caller) => {
        const bot = owner(caller)
        const id = String(args.id ?? '')
        if (library.getPage(id, bot) === undefined && library.getTracker(id, bot) === undefined) throw new Error(`There is nothing "${id}" in the library.`)
        const { path, until } = library.share(id, typeof args.hours === 'number' ? args.hours : 72, ctx.secret(), bot)
        ctx.changed(id)
        const address = ctx.address()
        return {
          link: `${address ?? ''}${path}`,
          worksUntil: ctx.showTime(until * 1000),
          note: address === undefined
            ? 'Give the owner this link as it is. It opens in their app, but not for others, because the server has no address of its own yet. The owner can set one in the app under Settings, Server address.'
            : 'Give the owner the whole link. They can end it early in the Library.',
        }
      },
    }),
  ]
}
