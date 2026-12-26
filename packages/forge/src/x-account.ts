/**
 * The owner's own account at X. X lets nobody post with the key of an app alone, so the owner makes an app there and
 * signs in with it (OAuth 2.0 with PKCE). The token lasts two hours and renews itself.
 * @module @nyx-os/forge/x-account
 */

import type { CredentialsVault, SettingsStore } from '@nyx-os/kernel'
import type { Reach } from './mcp.ts'
import { PluginSignIns, SignInProblem } from './mcp-sign-in.ts'

const API = 'https://api.x.com/2'
const SCOPES = 'tweet.read tweet.write users.read dm.read dm.write offline.access'
/** The setting with the name and the number of the account. */
const SETTING = 'xAccount'
/** What stands for X in the vault. Tools that she made herself never get anything that begins so. */
const ownName = (name: string): string => name.replace(/^PLUGIN_/, 'ACCOUNT_')
export const X_TOKEN = ownName(PluginSignIns.tokenName('x'))

export interface XPerson { readonly id: string, readonly username: string }

export class XAccount {
  private readonly signIns: PluginSignIns
  private readonly vault: CredentialsVault
  private readonly settings: SettingsStore
  private readonly fetchFn: typeof fetch

  constructor({ vault, settings, reach, fetchFn }: { readonly vault: CredentialsVault, readonly settings: SettingsStore, readonly reach: Reach, readonly fetchFn: typeof fetch }) {
    this.vault = vault
    this.settings = settings
    this.fetchFn = fetchFn
    this.signIns = new PluginSignIns({ reach, vault: {
      resolve: name => vault.resolve(ownName(name)), setSecret: (name, value) => { vault.setSecret(ownName(name), value) }, deleteSecret: name => vault.deleteSecret(ownName(name)),
    } })
  }

  /** Whose account it is, once the sign-in was tried. */
  get owner(): XPerson | undefined {
    const kept = this.settings.get(SETTING) as XPerson | null | undefined
    return kept?.id === undefined || !this.vault.has(X_TOKEN) ? undefined : kept
  }

  /** @returns the address at X for the owner's browser */
  begin(clientId: string, clientSecret: string, returnTo: string): { readonly url: string, readonly state: string } {
    return this.signIns.beginAt('x', {
      issuer: 'https://x.com', signInAddress: 'https://x.com/i/oauth2/authorize', tokenAddress: `${API}/oauth2/token`, scope: SCOPES,
      client: { id: clientId, ...(clientSecret === '' ? {} : { secret: clientSecret, how: 'client_secret_basic' }) },
    }, returnTo)
  }

  /** The owner is back. Connected is she only when X tells whose account it is. */
  async finish(back: { readonly state: string, readonly code: string, readonly error: string, readonly issuer: string }): Promise<XPerson> {
    await this.signIns.finish(back)
    try {
      const { data } = await this.ask('/users/me') as { data?: Partial<XPerson> }
      if (data?.id === undefined || data.username === undefined) throw new SignInProblem('X doesn\'t say whose account this is. Try it once more.')
      const person = { id: data.id, username: data.username }
      this.settings.set(SETTING, person)
      return person
    } catch (error) {
      this.forget()
      throw error
    }
  }

  forget(): void {
    this.signIns.forget('x')
    this.settings.set(SETTING, null)
  }

  /** Ask X for something as the owner. */
  async ask(path: string, body?: object): Promise<unknown> {
    await this.signIns.renew('x', false)
    let res = await this.call(path, body)
    // X didn't take the token, so nothing happened yet, and a second try can't do anything twice.
    if (res.status === 401 && await this.signIns.renew('x', true)) res = await this.call(path, body)
    const text = await res.text()
    if (res.ok) return text.trim() === '' ? { ok: true } : JSON.parse(text) as unknown
    if (res.status === 401) throw new SignInProblem('X doesn\'t know the owner\'s sign-in any more. The owner connects it again in the app under Connections, X.')
    if (res.status === 402) throw new SignInProblem('X charges for each call, and there is no credit left. The owner buys some at console.x.com.')
    if (res.status === 429) throw new SignInProblem('X says that this was too much at once. Try again in 15 minutes.')
    throw new SignInProblem(`X said no (${res.status}): ${reasonIn(text)}`)
  }

  private call(path: string, body: object | undefined): Promise<Response> {
    const { fetchFn } = this
    return fetchFn(`${API}${path}`, {
      headers: { authorization: `Bearer ${this.vault.resolve(X_TOKEN) ?? ''}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000),
    })
  }

  /** Look at a step before the owner says yes to it, so that their yes isn't for nothing. */
  check(op: string, params: Readonly<Record<string, unknown>>): void {
    if (!['post_tweet', 'send_message'].includes(op)) return
    if (wordIn(params, 'text') === '') throw new Error('Without "text" there is nothing to send.')
    const id = op === 'send_message' ? 'to' : 'replyTo'
    if (!/^\d{1,19}$/.test(wordIn(params, id)) && !(id === 'replyTo' && wordIn(params, id) === '')) throw new Error(`"${id}" is the number that X gives, as text. It stands in what list_mentions, read_messages and search_recent bring.`)
  }

  /** Who a number belongs to. */
  async nameOf(id: string): Promise<string> {
    const { data } = await this.ask(`/users/${id.trim()}`) as { data?: { username?: string } }
    if (data?.username === undefined) throw new SignInProblem('X knows nobody with this number.')
    return `@${data.username}`
  }

  /** What she can do there. Undefined for a step that doesn't exist. */
  async run(op: string, params: Readonly<Record<string, unknown>>): Promise<unknown> {
    const word = (name: string): string => wordIn(params, name)
    this.check(op, params)
    const most = (least: number): number => Math.max(least, Math.min(50, Math.floor(Number(params.limit ?? 10)) || 10))
    const posts = 'tweet.fields=created_at,author_id,conversation_id&expansions=author_id&user.fields=username,name'
    switch (op) {
      case 'search_recent': return this.ask(`/tweets/search/recent?query=${encodeURIComponent(word('query'))}&max_results=${most(10)}&${posts}`)
      case 'list_mentions': return this.ask(`/users/${this.needOwner().id}/mentions?max_results=${most(5)}&${posts}`)
      case 'read_messages': return this.ask(`/dm_events?event_types=MessageCreate&max_results=${most(1)}&dm_event.fields=id,text,created_at,dm_conversation_id,sender_id&expansions=sender_id&user.fields=username,name`)
      case 'post_tweet': return this.ask('/tweets', { text: word('text'), ...(word('replyTo') === '' ? {} : { reply: { in_reply_to_tweet_id: word('replyTo') } }) })
      case 'send_message': return this.ask(`/dm_conversations/with/${word('to')}/messages`, { text: word('text') })
      default: return undefined
    }
  }

  private needOwner(): XPerson {
    if (this.owner === undefined) throw new SignInProblem('The owner has to connect X once more, in the app under Connections, X.')
    return this.owner
  }
}

const wordIn = (params: Readonly<Record<string, unknown>>, name: string): string => String(params[name] ?? '').trim()

/** The reason in an answer of X, which has more than one shape for it. */
function reasonIn(text: string): string {
  try {
    const { detail, title, errors } = JSON.parse(text) as { detail?: string, title?: string, errors?: { message?: string }[] }
    return (detail ?? errors?.[0]?.message ?? title ?? 'without a reason').slice(0, 200)
  } catch {
    return 'without a reason'
  }
}
