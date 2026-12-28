/**
 * What she can do with the owner's mail and calendars, and with a mailbox of her own.
 * @module @nyx-os/forge/accounts/tools
 */

import { defineTool, type NyxTool, type NyxToolCallContext } from '@nyx-os/kernel'
import type { StageDraftInput } from '../drafts.ts'
import { wallTime } from './ical.ts'
import { readTime, showTime, type AccountBook } from './index.ts'

const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
const DAY = 86_400_000
const WHICH = 'One mailbox: "own" for the default dedicated address, "owner" for the personal default, or a specific address of either kind.'

/** Carry a step out when the owner lets her, and otherwise put it before them. `people` are the addresses that it reaches. */
export type Prepare = (draft: StageDraftInput, what: string, ctx: NyxToolCallContext, people?: readonly string[]) => Promise<object>

export function createAccountTools(book: AccountBook, zone: () => string, prepare: Prepare): NyxTool[] {
  const mail = { missing: () => book.missing('mail'), worksWith: () => book.connected('mail') }
  const newEvents = { missing: () => book.missing('new events'), worksWith: () => book.connected('calendar') }
  return [
    defineTool({
      name: 'mail_search',
      ...mail,
      description: 'Find mail, newest first, in the owner\'s mailboxes and in your own. `account` in the result says whose it is. Without words it lists the newest. Gives ids for mail_read. With `wait` it waits for a mail that is on its way, such as one with a code.',
      parameters: {
        words: { type: 'string', description: 'Words that stand in the mail.' },
        from: { type: 'string' },
        subject: { type: 'string' },
        unread: { type: 'boolean' },
        since: { type: 'string', description: 'A day, like 2026-12-24.' },
        folder: { type: 'string', description: 'inbox (default), sent, archive, all, spam, trash or a name.' },
        account: { type: 'string', description: `${WHICH} Default: all of them, and with \`wait\` your own if you have one.` },
        limit: { type: 'number' },
        wait: { type: 'number', description: 'Seconds to wait for new mail that fits, at most 120. It ends as soon as one comes. For a confirmation code or link that you just asked for.' },
      },
      execute: async (args, { signal }) => {
        const since = text(args.since)
        const [words, from, subject, folder, account] = [args.words, args.from, args.subject, args.folder, args.account].map(text)
        // A code that she waits for was sent to her own address, when she has one.
        const box = account ?? (typeof args.wait === 'number' && book.hasOwnMailbox ? 'own' : undefined)
        const { mails, more, problems, isNew } = await book.search({
          ...(words === undefined ? {} : { words }), ...(from === undefined ? {} : { from }), ...(subject === undefined ? {} : { subject }),
          ...(folder === undefined ? {} : { folder: folder === 'spam' ? 'junk' : folder }), ...(box === undefined ? {} : { account: box }),
          ...(typeof args.unread === 'boolean' ? { unread: args.unread } : {}),
          ...(since === undefined ? {} : { since: new Date(wallTime(readTime(since, zone()).at, zone())) }),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          ...(typeof args.wait === 'number' ? { wait: args.wait } : {}), ...(signal === undefined ? {} : { signal }),
        })
        const hint = typeof args.wait === 'number' && isNew !== true ? `Nothing new that fits came in that time.${mails.length === 0 ? '' : ' These are older.'} It may be in folder: spam.`
          : mails.length === 0 ? 'Nothing fits. Try fewer words, or folder: all.' : ''
        return { mails, ...(more > 0 ? { more } : {}), ...(problems.length > 0 ? { problems } : {}), ...(hint === '' ? {} : { hint }) }
      },
    }),
    defineTool({
      name: 'mail_read',
      ...mail,
      description: 'Read one mail as a whole. With `attachment` it saves that file into the folder mail of your workspace, where fs_read opens it.',
      parameters: { id: { type: 'string', required: true, description: 'From mail_search.' }, attachment: { type: 'number', description: 'The number of the file.' } },
      execute: async args => book.read(String(args.id ?? ''), typeof args.attachment === 'number' ? args.attachment : undefined),
    }),
    defineTool({
      name: 'mail_draft',
      ...mail,
      description: 'Write a mail in the owner\'s name, or from your own mailbox as yourself. Whether it goes out at once or waits for the owner\'s yes depends on their choice and on who gets it, and the answer says which. For an answer give `answers`, and leave out `to` and `subject`.',
      parameters: {
        text: { type: 'string', required: true, description: 'The whole mail, with greeting and name, as plain text. The name is the owner\'s, and in a mail from your own mailbox it is yours. There, tell somebody new in one short line that you are the owner\'s AI assistant.' },
        to: { type: 'string', description: 'One or more addresses. Never guess one.' },
        cc: { type: 'string' },
        bcc: { type: 'string' },
        subject: { type: 'string' },
        answers: { type: 'string', description: 'The id of the mail that this answers.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Paths of files in your workspace, at most 15 MB each.' },
        account: { type: 'string', description: `${WHICH} Replies use the original mailbox. New mail uses the personal default. With several mailboxes and no default, specify the requested address. Never guess.` },
      },
      execute: async (args, ctx) => {
        const [subject, answers, account] = [args.subject, args.answers, args.account].map(text)
        const { people, from, ...draft } = await book.prepareMail({
          to: args.to, cc: args.cc, bcc: args.bcc, text: String(args.text ?? ''),
          ...(subject === undefined ? {} : { subject }), ...(answers === undefined ? {} : { answers }), ...(account === undefined ? {} : { account }),
          ...(Array.isArray(args.files) ? { files: args.files.map(String) } : {}),
        })
        return { from, ...await prepare({ kind: 'mail:send', ...draft }, 'The mail is ready.', ctx, people) }
      },
    }),
    defineTool({
      name: 'mail_organize',
      ...mail,
      description: 'Sort mail of the owner or your own: mark it as read or with a star, or move it to the archive, the trash, spam or another folder. Nothing is deleted for good.',
      parameters: {
        ids: { type: 'array', required: true, items: { type: 'string' }, description: 'From mail_search, up to 200.' },
        action: { type: 'string', required: true, enum: ['read', 'unread', 'star', 'unstar', 'archive', 'trash', 'spam', 'move'] },
        folder: { type: 'string', description: 'For move: its name.' },
      },
      execute: async args => book.organize(Array.isArray(args.ids) ? args.ids.map(String) : [], String(args.action ?? ''), text(args.folder)),
    }),
    defineTool({
      name: 'calendar_look',
      missing: () => book.missing('calendar'),
      worksWith: () => book.connected('calendar'),
      description: 'See the owner\'s events in all connected calendars, and where two overlap. Without days it shows today and the next seven.',
      parameters: { from: { type: 'string', description: 'A day or time, like 2026-12-24.' }, to: { type: 'string', description: 'The last day.' } },
      execute: async (args) => {
        const here = zone()
        const from = text(args.from) === undefined ? readTime(showTime(Date.now(), here, true).slice(4), here).at : readTime(args.from, here).at
        const last = text(args.to) === undefined ? undefined : readTime(args.to, here)
        const to = last === undefined ? from + (text(args.from) === undefined ? 8 : 1) * DAY : last.isDay ? last.at + DAY : last.at
        if (to <= from || to - from > 400 * DAY) throw new Error('Choose at most a year, with the first day first.')
        const { events, problems } = await book.events(from, to)
        const timed = events.filter(event => !event.isAllDay)
        const overlaps: string[] = []
        for (const [i, event] of timed.entries()) {
          // They come by their start, so the first one that starts later ends the search.
          for (let j = i + 1; j < timed.length && overlaps.length < 20; j += 1) {
            const other = timed[j]
            if (other === undefined || other.start >= event.end) break
            if (other.uid !== event.uid) overlaps.push(`${event.title} and ${other.title}, ${showTime(other.start, here)}`)
          }
        }
        return {
          now: showTime(Date.now(), here),
          events: events.slice(0, 150).map(event => ({
            title: event.title,
            when: event.isAllDay ? `${showTime(event.start, here, true)}${event.end - event.start > 1.5 * DAY ? ` to ${showTime(event.end - DAY / 2, here, true)}` : ''}, all day` : `${showTime(event.start, here)} to ${showTime(event.end, here).slice(showTime(event.start, here, true) === showTime(event.end, here, true) ? -5 : 0)}`,
            ...(event.location === '' ? {} : { where: event.location }),
            ...(event.notes === '' ? {} : { notes: event.notes.slice(0, 400) }),
            calendar: event.calendar,
            ...(event.repeats ? { repeats: true } : {}),
            ...(event.id === '' ? {} : { id: event.id }),
          })),
          ...(overlaps.length === 0 ? {} : { overlaps }),
          ...(problems.length === 0 ? {} : { problems }),
        }
      },
    }),
    defineTool({
      name: 'calendar_draft',
      ...newEvents,
      description: 'Put a new event into the owner\'s calendar. Whether it waits for their yes is their choice, and the answer says which. Times are on the owner\'s clock. A calendar that is connected only as a link can be read, but not changed.',
      parameters: {
        title: { type: 'string', required: true },
        start: { type: 'string', required: true, description: 'Like 2026-12-24T15:00, or 2026-12-24 for a whole day.' },
        end: { type: 'string', description: 'Default: an hour later. For whole days, the last day.' },
        location: { type: 'string' },
        notes: { type: 'string' },
        repeat: { type: 'string', description: 'Like FREQ=WEEKLY;BYDAY=MO' },
        remindBefore: { type: 'number', description: 'Minutes.' },
        calendar: { type: 'string', description: 'Its name. Default: the first one that takes events.' },
      },
      execute: async (args, ctx) => {
        const [location, notes, repeat, calendar] = [args.location, args.notes, args.repeat, args.calendar].map(text)
        return prepare({ kind: 'calendar:add', ...await book.prepareEvent({
          title: String(args.title ?? ''), start: args.start, end: args.end,
          ...(location === undefined ? {} : { location }), ...(notes === undefined ? {} : { notes }), ...(repeat === undefined ? {} : { repeat }), ...(calendar === undefined ? {} : { calendar }),
          ...(typeof args.remindBefore === 'number' ? { remindBefore: args.remindBefore } : {}),
        }) }, 'The event is ready.', ctx)
      },
    }),
    defineTool({
      name: 'calendar_remove',
      ...newEvents,
      description: 'Remove an event from the owner\'s calendar. Whether it waits for their yes is their choice, and the answer says which. A repeating event goes with all its days. An event can\'t be changed, only removed and put in anew.',
      parameters: { id: { type: 'string', required: true, description: 'From calendar_look. An event without an id can\'t be changed.' }, day: { type: 'string', required: true, description: 'The day on which it is, like 2026-12-24.' } },
      execute: async (args, ctx) => {
        const { at } = readTime(args.day, zone())
        const event = (await book.events(at - DAY, at + 2 * DAY)).events.find(item => item.id !== '' && item.id === args.id)
        if (event === undefined) throw new Error('There is no such event on that day.')
        return prepare({
          kind: 'calendar:remove', title: `Remove "${event.title}"`, target: event.calendar,
          payload: { event: event.title, when: event.isAllDay ? showTime(event.start, zone(), true) : showTime(event.start, zone()), ...(event.repeats ? { careful: 'This event repeats. All its days go.' } : {}), calendar: event.calendar, technical: { id: event.id, etag: event.etag } },
        }, 'It is ready to be removed.', ctx)
      },
    }),
  ]
}
