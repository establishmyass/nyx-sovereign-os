import { expect, it } from 'vitest'
import { CalDav } from '../src/accounts/caldav.ts'

it('sends the password for a calendar over http only inside of the owner\'s own network', async () => {
  const asked: string[] = []
  const fetchFn = (async (url: URL) => { asked.push(url.href); return new Response('<x/>', { status: 207 }) }) as unknown as typeof fetch
  const calendars = (url: string): Promise<unknown> => new CalDav({ url, user: 'sam', password: 'secret' }, fetchFn).calendars()
  await expect(calendars('http://8.8.8.8/dav/')).rejects.toThrow('could read the password. Nothing was sent')
  expect(asked).toEqual([])
  for (const url of ['http://192.168.1.5/dav/', 'http://nas.local/dav/', 'https://dav.example/']) await calendars(url).catch(() => undefined)
  expect(new Set(asked.map(url => new URL(url).host))).toEqual(new Set(['192.168.1.5', 'nas.local', 'dav.example']))
})
