/**
 * Two slots: finding pages on the web, and reading a page that turns her own reader away.
 * @module @nyx-os/slots/search
 */

import { Refusal, Slot, type FirstAnswer, type OwnersKey, type SlotMaker } from '@nyx-os/kernel'

export const SEARCH_SLOT = 'search'
export const READER_SLOT = 'reader'

export interface FoundPage {
  readonly title: string
  readonly url: string
  readonly extract: string
  readonly date?: string
}

export type Recent = 'day' | 'week' | 'month' | 'year'

export interface SearchQuestion {
  readonly query: string
  readonly limit: number
  readonly recent: Recent | undefined
}

/** How a maker reaches its service. The way out knows the time limit, and keeps the key at the service that it is for. */
export type Reach = (url: string, init?: RequestInit) => Promise<Response>

/** A way out over `fetchFn`. A service that sends her on may do so only on its own computer: another one mustn't get the key. */
export const reachBy = (fetchFn: typeof fetch, ms: number, signal?: AbortSignal): Reach => async (url, init = {}) => {
  const until = AbortSignal.any([AbortSignal.timeout(ms), ...(signal === undefined ? [] : [signal])])
  let at = new URL(url)
  let ask = init
  for (let hops = 0; ; hops += 1) {
    const response = await fetchFn(at.href, { ...ask, redirect: 'manual', signal: until })
    const next = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
    if (next === null) return response
    await response.body?.cancel()
    const to = new URL(next, at)
    // http may lead to https there, and not back.
    if (to.hostname !== at.hostname || (at.protocol === 'https:' && to.protocol !== 'https:') || hops >= 3) throw new Error(`${at.hostname} sends her on to ${to.hostname}, and she doesn't take your key there.`)
    if (response.status === 303 || (response.status < 303 && (ask.method ?? 'GET') === 'POST')) {
      const { body: _body, method: _method, ...rest } = ask
      ask = rest
    }
    at = to
  }
}

export interface SearchMaker extends SlotMaker {
  search(question: SearchQuestion, ways: { readonly key: string, readonly reach: Reach }): Promise<FoundPage[]>
}

export interface ReadPage {
  readonly title: string
  readonly text: string
}

export interface PageReader extends SlotMaker {
  read(url: string, ways: { readonly key: string, readonly reach: Reach }): Promise<ReadPage | undefined>
}

/** One service after the other, until one of them finds something. */
export async function searchWith(slot: Slot<SearchMaker>, question: SearchQuestion, reach: Reach, signal?: AbortSignal, isTrial = false): Promise<FirstAnswer<SearchMaker, FoundPage[]>> {
  return slot.firstOf(async (maker, key) => {
    const pages = (await maker.search(question, { key, reach })).filter(page => /^https?:\/\//.test(page.url))
    return pages.length === 0 ? undefined : pages
  }, signal, isTrial)
}

/** One page has one address, however a service writes it. */
const samePage = (url: string): string => url.replace(/#.*$/, '').replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/$/, '')

/**
 * What several searches found, as one list without doubles. Each list keeps the order in which its service trusts the
 * pages, and a page that more than one of them found moves up.
 */
export function mergeFound(lists: readonly (readonly FoundPage[])[]): FoundPage[] {
  const all = new Map<string, { page: FoundPage, score: number }>()
  for (const pages of lists) {
    const seen = new Set<string>()
    for (const [place, page] of pages.entries()) {
      const id = samePage(page.url)
      if (seen.has(id)) continue
      seen.add(id)
      const known = all.get(id)
      // Usual weights for this: the first places count a little more, and being found twice counts a lot.
      const score = (known?.score ?? 0) + 1 / (60 + place)
      all.set(id, { page: known === undefined || page.extract.length > known.page.extract.length ? page : known.page, score })
    }
  }
  return [...all.values()].toSorted((a, b) => b.score - a.score).map(({ page }) => page)
}

/** Read the answer of a service, or say in plain words why there is none. */
export async function readAnswer(response: Response, name: string, hasKey = true): Promise<unknown> {
  if (response.ok) return response.json()
  await response.body?.cancel()
  if (/^40[123]$/.test(String(response.status))) throw new Refusal(!hasKey ? `${name} wants a key for this.` : response.status === 402 ? `${name} has no credit left.` : `${name} refused the key.`, { isForOwner: true })
  if (response.status === 429) throw new Refusal(`${name} got too many searches for now.`, { waitMs: 1000 * (Number(response.headers.get('retry-after')) || 0) })
  throw new Error(`${name} answered with ${response.status}.`)
}

export interface SearchTrial {
  readonly works: boolean
  /** The service that answered. */
  readonly with: string
  /** The first page it found, to show that it is real. */
  readonly found: string
  readonly problems: readonly string[]
}

/** Search for real, to see whether it works. */
export async function trySearch(slot: Slot<SearchMaker>, reach: Reach = reachBy((...args) => fetch(...args), 12_000)): Promise<SearchTrial> {
  const { maker, answer, problems } = await searchWith(slot, { query: 'weather forecast', limit: 3, recent: undefined }, reach, undefined, true)
  return { works: answer !== undefined, with: maker?.name ?? '', found: answer?.[0]?.title ?? '', problems }
}

/** The same with a key that isn't saved yet, and with nothing else that could answer in its place. */
export async function trySearchKey(makers: readonly SearchMaker[], name: string, value: string): Promise<SearchTrial> {
  return trySearch(new Slot({ id: SEARCH_SLOT, secret: asked => asked === name ? value : undefined }, makers.filter(({ needs }) => needs?.name === name)))
}

/** What the owner can choose from: first what is free and quick to get, and at the end what they would have to run themselves. */
export function searchChoices(makers: readonly SearchMaker[]): OwnersKey[] {
  const place = ({ isFree, page }: OwnersKey): number => isFree === true ? 0 : page === undefined ? 2 : 1
  return makers.flatMap(({ needs }) => needs === undefined ? [] : [needs]).sort((a, b) => place(a) - place(b))
}
