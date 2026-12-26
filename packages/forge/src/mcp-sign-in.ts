/**
 * Signs the owner in at a service, so that its plugin works without copying any key. The owner's browser goes to the
 * service, and comes back with a code that Nyx changes for a token of its own (OAuth 2.1 with PKCE, as the Model
 * Context Protocol asks for it).
 * @module @nyx-os/forge/mcp-sign-in
 */

import { createHash, randomBytes } from 'node:crypto'
import { isLocalHost } from '@nyx-os/kernel'
import type { Reach } from './mcp.ts'

/** A reason that the owner can read. */
export class SignInProblem extends Error {}

/** What is kept of a sign-in. It is as secret as the token itself. */
interface Grant {
  readonly issuer: string
  readonly tokenAddress: string
  readonly client: Client
  readonly returnTo: string
  readonly resource: string
  readonly refresh: string
  readonly endsAt: number
  /** The service doesn't know her any more, so she has to present herself again. */
  readonly isForgotten?: boolean
}

export interface Client { readonly id: string, readonly secret?: string, readonly how?: string }

/** What another one says about itself at an address. */
export interface KnownService { readonly issuer: string, readonly signInAddress: string, readonly tokenAddress: string, readonly client: Client, readonly scope: string }

interface Open {
  readonly name: string
  readonly verifier: string
  readonly issuer: string
  readonly namesIssuer: boolean
  readonly tokenAddress: string
  readonly client: Client
  readonly returnTo: string
  readonly resource: string
  readonly openedAt: number
}

export interface SignInDoors {
  readonly reach: Reach
  readonly vault: { resolve(name: string): string | undefined, setSecret(name: string, value: string): void, deleteSecret(name: string): boolean }
}

const TEN_MINUTES = 10 * 60_000
const FIVE_MINUTES = 5 * 60_000

interface Said { readonly status: number, readonly body: Record<string, unknown> }

const objectIn = (text: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch {
    return {}
  }
}
const word = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const plain = (address: string): string => address.replace(/\/$/, '')
const words = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

/** `name="value"` in a WWW-Authenticate header. */
const inChallenge = (challenge: string, name: string): string => new RegExp(`(?:^|[\\s,])${name}=(?:"([^"]*)"|([^\\s,]+))`, 'i').exec(challenge)?.slice(1).find(Boolean) ?? ''

export class PluginSignIns {
  private readonly doors: SignInDoors
  private readonly open = new Map<string, Open>()
  private readonly renewing = new Map<string, Promise<boolean>>()

  constructor(doors: SignInDoors) {
    this.doors = doors
  }

  /** Where the token of a plugin is kept. */
  static tokenName(plugin: string): string { return `PLUGIN_${plugin.toUpperCase()}_TOKEN` }
  private static grantName(plugin: string): string { return `PLUGIN_${plugin.toUpperCase()}_SIGN_IN` }

  /**
   * Find out where the owner signs in for a plugin.
   * @param challenge what the service said when it refused her without a token
   * @param returnTo where the browser comes back to
   * @param clientPage an address that says who she is, for services that read it there
   * @returns the address for the owner's browser
   */
  async begin(name: string, address: URL, challenge: string, returnTo: string, clientPage: string | undefined): Promise<{ readonly url: string, readonly state: string }> {
    const home = isLocalHost(address.hostname)
    const about = await this.aboutPlugin(address, challenge, home)
    const issuer = words(about.authorization_servers)[0] ?? address.origin
    const service = await this.aboutService(this.checked(issuer, home), home)
    // Otherwise a bad service could show the sign-in of a good one, and get the code that comes from there.
    const named = word(service.issuer) || issuer
    if (!URL.canParse(named) || new URL(named).origin !== new URL(issuer).origin) throw new SignInProblem('The sign-in of this plugin calls itself another service, so she stopped.')
    const [signInAddress, tokenAddress] = [word(service.authorization_endpoint), word(service.token_endpoint)]
    if (signInAddress === '' || tokenAddress === '') throw new SignInProblem('This service doesn\'t say where to sign in. Maybe it takes a token instead.')
    if (!words(service.code_challenge_methods_supported).includes('S256')) throw new SignInProblem('The sign-in of this service isn\'t safe enough: it doesn\'t protect the code on its way back.')
    const target = this.checked(signInAddress, home)
    this.checked(tokenAddress, home)
    const client = await this.clientFor(name, named, service, returnTo, clientPage, home)
    // Without what stands behind the "?", because that may be a key.
    const resource = word(about.resource) || `${address.origin}${address.pathname}`
    const scope = inChallenge(challenge, 'scope') || words(about.scopes_supported).join(' ')
    return this.openAt(name, { issuer: named, signInAddress: target.href, tokenAddress, client, scope }, returnTo, resource, service.authorization_response_iss_parameter_supported === true)
  }

  /** Sign in at a service that doesn't describe itself, but is well known, with a client that the owner made there. */
  beginAt(name: string, service: KnownService, returnTo: string): { readonly url: string, readonly state: string } {
    return this.openAt(name, service, returnTo, '', false)
  }

  private openAt(name: string, { issuer, signInAddress, tokenAddress, client, scope }: KnownService, returnTo: string, resource: string, namesIssuer: boolean): { readonly url: string, readonly state: string } {
    const target = new URL(signInAddress)
    const [state, verifier] = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')]
    const asked = {
      response_type: 'code', client_id: client.id, redirect_uri: returnTo, state, ...(resource === '' ? {} : { resource }),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      ...(scope === '' ? {} : { scope }),
    }
    for (const [key, value] of Object.entries(asked)) target.searchParams.set(key, value)
    for (const [key, item] of this.open) if (Date.now() - item.openedAt > TEN_MINUTES || item.name === name) this.open.delete(key)
    this.open.set(state, { name, verifier, issuer, namesIssuer, tokenAddress, client, returnTo, resource, openedAt: Date.now() })
    return { url: target.href, state }
  }

  /** The owner came back from the service. Each way back counts once. @returns the plugin's name */
  async finish(back: { readonly state: string, readonly code: string, readonly error: string, readonly issuer: string }): Promise<string> {
    const open = this.open.get(back.state)
    this.open.delete(back.state)
    if (open === undefined || Date.now() - open.openedAt > TEN_MINUTES) throw new SignInProblem('This sign-in is too old. Press "Connect" once more.')
    if (back.issuer === '' ? open.namesIssuer : plain(back.issuer) !== plain(open.issuer)) throw new SignInProblem('The answer came from another service than the one you signed in at, so she stopped.')
    if (back.error !== '' || back.code === '') throw new SignInProblem(back.error === 'access_denied' ? 'You said no there, so nothing is connected.' : 'The service ended the sign-in without a code. Try it once more.')
    const said = await this.token(open.tokenAddress, open.client, { grant_type: 'authorization_code', code: back.code, redirect_uri: open.returnTo, code_verifier: open.verifier, ...(open.resource === '' ? {} : { resource: open.resource }) })
    if (said.status >= 400) throw new SignInProblem('The service didn\'t take the code from your sign-in. Try it once more.')
    this.keep(open.name, open, said.body, '')
    return open.name
  }

  /** Whether the owner began a sign-in that is still open, so that a page can wait for it. */
  isOpen(state: string): boolean { return this.open.has(state) }

  /** Make sure that the token still works. One renewal at a time: many services take each renewal key only once. */
  async renew(name: string, isRefused: boolean): Promise<boolean> {
    const running = this.renewing.get(name)
    if (running !== undefined) return running
    const grant = this.grant(name)
    if (grant === undefined) return false
    if (!isRefused && (grant.endsAt === 0 || Date.now() < grant.endsAt - FIVE_MINUTES)) return true
    if (grant.refresh === '') return false
    const work = this.renewNow(name, grant).finally(() => { this.renewing.delete(name) })
    this.renewing.set(name, work)
    return work
  }

  forget(name: string): void {
    this.doors.vault.deleteSecret(PluginSignIns.grantName(name))
    this.doors.vault.deleteSecret(PluginSignIns.tokenName(name))
    for (const [key, item] of this.open) if (item.name === name) this.open.delete(key)
  }

  private async renewNow(name: string, grant: Grant): Promise<boolean> {
    const said = await this.token(grant.tokenAddress, grant.client, { grant_type: 'refresh_token', refresh_token: grant.refresh, ...(grant.resource === '' ? {} : { resource: grant.resource }) })
    if (said.status < 400) { this.keep(name, grant, said.body, grant.refresh); return true }
    // Only the owner can sign in again. Without this, she would knock with a dead key every time.
    const reason = word(said.body.error)
    const isForgotten = ['invalid_client', 'unauthorized_client'].includes(reason)
    if (said.status < 500 && (isForgotten || reason === 'invalid_grant')) this.doors.vault.setSecret(PluginSignIns.grantName(name), JSON.stringify({ ...grant, refresh: '', isForgotten }))
    return false
  }

  private keep(name: string, from: Omit<Grant, 'refresh' | 'endsAt'>, body: Record<string, unknown>, before: string): void {
    const token = word(body.access_token)
    if (token === '') throw new SignInProblem('The service gave no token after your sign-in. Try it once more.')
    const seconds = typeof body.expires_in === 'number' ? body.expires_in : 0
    const { issuer, tokenAddress, client, returnTo, resource } = from
    const grant: Grant = { issuer, tokenAddress, client, returnTo, resource, refresh: word(body.refresh_token) || before, endsAt: seconds > 0 ? Date.now() + seconds * 1000 : 0 }
    // The renewal key goes first: an old token renews itself, a lost renewal key doesn't.
    this.doors.vault.setSecret(PluginSignIns.grantName(name), JSON.stringify(grant))
    this.doors.vault.setSecret(PluginSignIns.tokenName(name), token)
  }

  private grant(name: string): Grant | undefined {
    const saved = this.doors.vault.resolve(PluginSignIns.grantName(name))
    return saved === undefined ? undefined : JSON.parse(saved) as Grant
  }

  private async aboutPlugin(address: URL, challenge: string, home: boolean): Promise<Record<string, unknown>> {
    const named = inChallenge(challenge, 'resource_metadata')
    const path = address.pathname.replace(/\/$/, '')
    const places = named !== '' ? [named] : [...new Set([`${address.origin}/.well-known/oauth-protected-resource${path}`, `${address.origin}/.well-known/oauth-protected-resource`])]
    const about = await this.firstOf(places, home, body => words(body.authorization_servers).length > 0) ?? {}
    // A page for another service would get her a token that is meant for that one.
    const resource = word(about.resource)
    if (resource !== '' && (!URL.canParse(resource) || new URL(resource).origin !== address.origin)) throw new SignInProblem('This plugin names another service as its own, so she stopped.')
    return about
  }

  private async aboutService(issuer: URL, home: boolean): Promise<Record<string, unknown>> {
    const path = issuer.pathname.replace(/\/$/, '')
    const places = path === ''
      ? [`${issuer.origin}/.well-known/oauth-authorization-server`, `${issuer.origin}/.well-known/openid-configuration`]
      : [`${issuer.origin}/.well-known/oauth-authorization-server${path}`, `${issuer.origin}/.well-known/openid-configuration${path}`, `${issuer.origin}${path}/.well-known/openid-configuration`]
    const found = await this.firstOf(places, home, body => word(body.token_endpoint) !== '')
    if (found === undefined) throw new SignInProblem('This service doesn\'t say where to sign in. Maybe it takes a token instead.')
    return found
  }

  private async firstOf(places: readonly string[], home: boolean, isRight: (body: Record<string, unknown>) => boolean): Promise<Record<string, unknown> | undefined> {
    for (const place of places) {
      const said = await this.ask(this.checked(place, home), home, { headers: { accept: 'application/json' } })
      if (said.status < 300 && isRight(said.body)) return said.body
    }
    return undefined
  }

  /** Tell the service who she is. One that knows her already isn't asked again. */
  private async clientFor(name: string, issuer: string, service: Record<string, unknown>, returnTo: string, clientPage: string | undefined, home: boolean): Promise<Client> {
    const before = this.grant(name)
    // A sign-in that was begun and never came back is a sign that the service doesn't know her any more.
    const isStuck = [...this.open.values()].some(item => item.name === name && item.client.id === before?.client.id)
    if (before?.issuer === issuer && before.returnTo === returnTo && before.isForgotten !== true && !isStuck) return before.client
    const place = word(service.registration_endpoint)
    if (place === '') {
      if (service.client_id_metadata_document_supported === true && clientPage !== undefined) return { id: clientPage }
      throw new SignInProblem('This service only lets programs in that it knows. If it offers a token, use that instead.')
    }
    const said = await this.ask(this.checked(place, home), home, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(whoSheIs(returnTo)) })
    const [id, secret, how] = [word(said.body.client_id), word(said.body.client_secret), word(said.body.token_endpoint_auth_method)]
    if (said.status >= 400 || id === '') throw new SignInProblem('This service only lets programs in that it knows. If it offers a token, use that instead.')
    return { id, ...(secret === '' ? {} : { secret }), ...(how === '' ? {} : { how }) }
  }

  private async token(place: string, client: Client, asked: Record<string, string>): Promise<Said> {
    const home = isLocalHost(new URL(place).hostname)
    const isBasic = client.secret !== undefined && client.how === 'client_secret_basic'
    const form = new URLSearchParams(asked)
    if (!isBasic) form.set('client_id', client.id)
    if (client.secret !== undefined && !isBasic) form.set('client_secret', client.secret)
    const basic = Buffer.from(`${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret ?? '')}`).toString('base64')
    return this.ask(this.checked(place, home), home, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...(isBasic ? { authorization: `Basic ${basic}` } : {}) }, body: form.toString() })
  }

  /** An address that a service named. A stranger must not lead her, or the owner's browser, into the owner's network. */
  private checked(place: string, home: boolean): URL {
    const url = URL.canParse(place) ? new URL(place) : undefined
    const isSafe = url !== undefined && (home ? ['https:', 'http:'].includes(url.protocol) && isLocalHost(url.hostname) || url.protocol === 'https:' : url.protocol === 'https:' && !isLocalHost(url.hostname))
    if (!isSafe) throw new SignInProblem('The service sends her to an address that isn\'t safe, so she stopped.')
    return url
  }

  private async ask(url: URL, home: boolean, init: { readonly method?: string, readonly headers: Record<string, string>, readonly body?: string }): Promise<Said> {
    const res = await this.doors.reach(url, { ...init, signal: AbortSignal.timeout(15_000) }, home).catch((error: unknown) => {
      throw error instanceof Error && error.message.includes('private network') ? new SignInProblem('The service sends her to an address in your own network, so she stopped.') : error
    })
    let text = ''
    const decoder = new TextDecoder()
    for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
      text += decoder.decode(chunk, { stream: true })
      if (text.length > 300_000) break
    }
    return { status: res.status, body: objectIn(text) }
  }
}

/** How she presents herself. She can keep no secret of a service that anybody can read in her code, so she has none. */
export const whoSheIs = (returnTo: string): Record<string, unknown> => ({
  client_name: 'Nyx',
  client_uri: 'https://github.com/establishmyass/nyx-sovereign-os',
  redirect_uris: [returnTo],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
})
