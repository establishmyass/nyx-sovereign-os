/**
 * Her plugins, for the owner to see, add, switch off and remove. Where a service lets the owner sign in, that is all
 * there is to do.
 * @module @nyx-os/web/plugin-routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { whoSheIs, type NyxForgeService } from '@nyx-os/forge'
import { publicAddress, writeJson, type CredentialsVault, type Disposer, type NyxHttpServer, type NyxKernel, type SettingsStore } from '@nyx-os/kernel'
import { RequestError, readJson, sendJson, text, type JsonBody } from './json-route.ts'
import { PluginDesk, WAY_BACK, WHO_SHE_IS, wordsForTrouble } from './plugin-desk.ts'
import { PLUGIN_PICKS } from './ready-made.ts'

/** A native client can supply its own Origin. Only the actual loopback listener or configured public site may receive the code. */
export function wayBackTo(kernel: NyxKernel, origin: string): string {
  const own = URL.parse(publicAddress(kernel.get<SettingsStore>('settings'), kernel.get<CredentialsVault>('vault')?.resolve('NYX_PUBLIC_URL')) ?? '')
  if (own?.protocol === 'https:' && !own.username && !own.password) return own.origin
  const here = URL.parse(origin)
  const port = kernel.get<NyxHttpServer>('http')?.port
  if (here && here.origin === origin && here.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(here.hostname)
      && Number(here.port || 80) === port) return here.origin
  throw new RequestError('To sign in at a service, open Nyx at the server address first. Services send you back only to an address with https.')
}

export function registerPluginRoutes(kernel: NyxKernel, http: NyxHttpServer): Disposer[] {
  const forge = (): NyxForgeService => kernel.require<NyxForgeService>('forge')
  const vault = (): CredentialsVault => kernel.require<CredentialsVault>('vault')
  const desk = new PluginDesk(forge, vault)
  const post = (path: string, run: (body: JsonBody, origin: string) => object | Promise<object>): Disposer => http.register({
    kind: 'exact', method: 'POST', path, auth: 'required',
    handler: async (req, res) => { await sendJson(res, async () => run(await readJson(req, 65_536), req.headers.origin ?? '')) },
  })

  return [
    http.register({ kind: 'exact', method: 'GET', path: '/api/plugins', auth: 'required', handler: async (_req, res) => {
      await sendJson(res, () => {
        const plugins = forge().listMcpServers()
        return { plugins: plugins.map(plugin => desk.show(plugin)), picks: PLUGIN_PICKS.map(({ address, ...pick }) => ({ ...pick, isAdded: plugins.some(plugin => plugin.config.url === address) })) }
      })
    } }),
    post('/api/plugins/add', async (body, origin) => {
      try {
        return await desk.add(body, () => wayBackTo(kernel, origin))
      } catch (error) {
        throw error instanceof RequestError ? error : new RequestError(wordsForTrouble(error, PLUGIN_PICKS.find(item => item.id === body.pick)?.name ?? (text(body.name) || 'The plugin')))
      }
    }),
    // The app asks again until the owner is back.
    post('/api/plugins/wait', async body => await desk.wait(text(body.state)) ?? { plugin: null }),
    post('/api/plugins/try', async body => ({ plugin: desk.show(await forge().syncMcpServer(desk.known(text(body.id)).name)) })),
    post('/api/plugins/switch', async body => ({ plugin: desk.show(await forge().switchMcpServer(desk.known(text(body.id)).name, body.isOn === true)) })),
    post('/api/plugins/accept', body => ({ plugin: desk.accept(text(body.id), text(body.pin)) })),
    post('/api/plugins/place', async body => ({ plugin: await desk.place(text(body.id), body.isBesideHer === true) })),
    post('/api/plugins/remove', body => ({ removed: desk.remove(text(body.id)) })),
    http.register({ kind: 'exact', method: 'GET', path: WHO_SHE_IS, auth: 'anonymous', handler: (_req, res) => {
      const own = publicAddress(kernel.get<SettingsStore>('settings'), vault().resolve('NYX_PUBLIC_URL')) ?? ''
      writeJson(res, 200, { client_id: `${own}${WHO_SHE_IS}`, ...whoSheIs(`${own}${WAY_BACK}`) })
    } }),
    // Open to everybody, because the browser that comes back may be another one than hers, as on a phone with the app.
    // Only the owner can begin a sign-in, and its secret word counts once and for ten minutes.
    http.register({ kind: 'exact', method: 'GET', path: WAY_BACK, auth: 'anonymous', handler: async (req, res, url) => {
      const { words, isGood } = await desk.finish(url)
      if (http.authenticate(req) !== undefined) {
        res.writeHead(303, { location: '/connections?part=plugins', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
        res.end()
        return
      }
      sayGoodbye(req, res, words, isGood)
    } }),
  ]
}

/** For a browser that isn't signed in to her: how it ended, and that the owner can go back to the app. */
export function sayGoodbye(req: IncomingMessage, res: ServerResponse, words: string, isGood: boolean): void {
  const isZh = /(?:^|;\s*)nyx_lang=zh\b/.test(req.headers.cookie ?? '') || /^\s*zh\b/i.test(req.headers['accept-language'] ?? '')
  const plain = words.replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`)
  const [title, about] = isZh ? [isGood ? '已连接' : '未能连接', '您可以关闭此页面，回到 Nyx。'] : [isGood ? 'Connected' : 'Not connected', 'You can close this page and go back to Nyx.']
  res.writeHead(isGood ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'; frame-ancestors \'none\'; base-uri \'none\'' })
  res.end(`<!doctype html><html lang="${isZh ? 'zh' : 'en'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>body{font:18px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-content:center;padding:24px;text-align:center;color:#1c1a22;background:#faf9fc}p{margin:.4em 0;max-width:30em}h1{font-size:28px;margin:0}@media(prefers-color-scheme:dark){body{color:#f2f0f7;background:#131118}}</style><h1>${title}</h1>${isZh && isGood ? '' : `<p>${plain}</p>`}<p>${about}</p>`)
}
