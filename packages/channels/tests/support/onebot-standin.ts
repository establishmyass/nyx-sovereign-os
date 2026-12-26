/** Stands in for a OneBot v11 server such as NapCat: one WebSocket for events and calls, with an access token. */

import { startSocketStandin, type Line } from './socket-standin.ts'

export const ONEBOT_TOKEN = 'the-access-token'

/** @param options `refusesLate`: it opens the line first and refuses the token then, as NapCat does. */
export async function startOneBotStandin({ refusesLate = false }: { readonly refusesLate?: boolean } = {}) {
  const calls: { readonly action: string, readonly params: Record<string, unknown> }[] = []
  const answers = new Map<string, object>()
  let live: Line | undefined
  let isDumb = false
  const knows = (authorization: string | undefined): boolean => authorization === `Bearer ${ONEBOT_TOKEN}`
  const server = await startSocketStandin({
    status: request => knows(request.headers.authorization) || (refusesLate && request.headers.upgrade !== undefined) ? undefined : 401,
    opened: (line) => {
      if (!knows(line.request.headers.authorization)) { line.send(JSON.stringify({ status: 'failed', retcode: 1403, data: null, message: 'token验证失败', wording: 'token验证失败', echo: null })); line.close(1000); return }
      live = line
      line.send(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: 900, time: 1 }))
    },
    hear: (data, line) => {
      const { action, params = {}, echo } = JSON.parse(String(data)) as { action: string, params?: Record<string, unknown>, echo: string }
      calls.push({ action, params })
      if (isDumb) return
      const own = answers.get(action)
      const usual = action === 'get_login_info' ? { user_id: 900, nickname: 'Luna' } : action === 'get_status' ? { online: true, good: true } : { message_id: calls.length }
      line.send(JSON.stringify({ status: 'ok', retcode: 0, data: usual, ...own, echo }))
    },
  })
  let next = 1
  return {
    url: server.url, lines: server.lines, calls, answers,
    write(from: number, message: unknown, group?: number): void {
      live?.send(JSON.stringify({ time: 1, self_id: 900, post_type: 'message', message_type: group === undefined ? 'private' : 'group', sub_type: group === undefined ? 'friend' : 'normal', message_id: next++, user_id: from, ...(group === undefined ? {} : { group_id: group }), message, raw_message: '', font: 0, sender: { user_id: from, nickname: `n${from}` } }))
    },
    /** It hears calls and answers none. */
    fallSilent(is: boolean): void { isDumb = is },
    cut(): void { live?.close(1001) },
    close: server.close,
  }
}
