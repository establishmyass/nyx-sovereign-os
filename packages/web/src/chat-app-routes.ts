/**
 * The forms under Connections for the chat apps, and the owner's account at X. Each of them is tried with the app itself
 * before anything is kept.
 * @module @nyx-os/web/chat-app-routes
 */

import { ChatProblem, TelegramProblem, type InboundChatChannel, type NyxChannelsService } from '@nyx-os/channels'
import { SignInProblem, type NyxForgeService } from '@nyx-os/forge'
import type { Disposer, NyxHttpServer, NyxKernel } from '@nyx-os/kernel'
import { wants } from './ability-routes.ts'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { sayGoodbye, wayBackTo } from './plugin-routes.ts'

/** Where X sends the owner's browser back to. The owner writes it into their app at X. */
export const X_WAY_BACK = '/x-signed-in'
/** The fields of all the forms. */
const FIELDS = ['token', 'secret', 'phoneId', 'appId', 'server', 'sid', 'number', 'accounts', 'people']

const isOver = (since: number): boolean => Date.now() - since > 10 * 60_000

export function registerChatAppRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const channels = (): NyxChannelsService => kernel.require<NyxChannelsService>('channels')
  const forge = (): NyxForgeService => kernel.require<NyxForgeService>('forge')
  const post = (path: string, run: (body: JsonBody, origin: string) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => {
      await sendJson(res, async () => {
        const body = await readJson(req, 16_384)
        try {
          return await run(body, req.headers.origin ?? '')
        } catch (error) {
          throw error instanceof ChatProblem || error instanceof TelegramProblem || error instanceof SignInProblem ? new RequestError(error.message) : error
        }
      })
    },
  })
  const appIn = (body: JsonBody): InboundChatChannel => {
    const known = channels().listAccess().find(({ channel }) => channel === body.channel)
    if (known === undefined) throw new RequestError('There is no such chat app.')
    return known.channel
  }

  /** Sign-ins at X that wait for the owner, and how the others ended. */
  const waiting = new Map<string, { readonly since: number, done?: { readonly username?: string, readonly problem?: string } }>()

  return [
    post('/api/nyx/chat-app', async (body) => {
      const channel = appIn(body)
      if (body.remove === true) { await channels().disconnectApp(channel); return {} }
      const given = Object.fromEntries(FIELDS.flatMap(name => typeof body[name] === 'string' ? [[name, body[name]]] : []))
      return { name: await channels().connectApp(channel, given), wayIn: channels().wayIn(channel) ?? null }
    }),
    post('/api/nyx/chat-app/allow', async (body) => { await channels().allowAccount(appIn(body), text(body.account)); return {} }),
    post('/api/nyx/chat-app/way-in', body => ({ wayIn: channels().wayIn(appIn(body)) ?? null })),
    post('/api/nyx/chat-app/decides', (body) => {
      channels().setTelegramDecides({ ...(typeof body.questions === 'boolean' ? { questions: body.questions } : {}), ...(typeof body.drafts === 'boolean' ? { drafts: body.drafts } : {}) })
      return {}
    }),

    post('/api/nyx/x', (body, origin) => {
      const clientId = text(body.clientId)
      if (clientId === '' || /\s/.test(clientId + text(body.clientSecret))) throw new RequestError('Copy the Client ID whole. It has no spaces in it.')
      const { url, state } = forge().x.begin(clientId, text(body.clientSecret), `${wayBackTo(kernel, origin)}${X_WAY_BACK}`)
      for (const [key, { since }] of waiting) if (isOver(since)) waiting.delete(key)
      waiting.set(state, { since: Date.now() })
      return { url, state }
    }),
    // The app asks again until the owner is back.
    post('/api/nyx/x/wait', async (body) => {
      const state = text(body.state)
      const until = Date.now() + 20_000
      for (;;) {
        const open = waiting.get(state)
        if (open === undefined || isOver(open.since)) throw new RequestError('This took too long. Press "Connect" once more.')
        if (open.done?.problem !== undefined) throw new RequestError(open.done.problem)
        if (open.done !== undefined || Date.now() > until) return { username: open.done?.username ?? null }
        await new Promise<void>((resolve) => { setTimeout(resolve, 300) })
      }
    }),
    post('/api/nyx/x/way-back', (_body, origin) => ({ address: `${wayBackTo(kernel, origin)}${X_WAY_BACK}` })),
    post('/api/nyx/x/remove', () => { forge().x.forget(); return {} }),
    // Open to everybody, like the way back of the plugins: the secret word counts once, and only the owner can begin.
    http.register({ kind: 'exact', method: 'GET', path: X_WAY_BACK, auth: 'anonymous', handler: async (req, res, url) => {
      const word = (name: string): string => url.searchParams.get(name) ?? ''
      const open = waiting.get(word('state'))
      let done: { username?: string, problem?: string }
      try {
        const { username } = await forge().x.finish({ state: word('state'), code: word('code'), error: word('error'), issuer: word('iss') })
        wants(kernel, 'services')
        done = { username }
      } catch (error) {
        done = { problem: error instanceof SignInProblem ? error.message : 'Your server can\'t reach X right now. Try again in a few minutes.' }
      }
      if (open !== undefined) open.done = done
      if (http.authenticate(req) !== undefined) {
        res.writeHead(303, { location: '/connections', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
        res.end()
        return
      }
      sayGoodbye(req, res, done.problem ?? '', done.problem === undefined)
    } }),
  ]
}
