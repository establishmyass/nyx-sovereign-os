/**
 * The owner's logins for websites. Passwords and authenticator keys are sealed in the vault. She learns only for which
 * site there is one and which user name it has.
 * @module @nyx-os/browser/logins
 */

import { randomBytes, randomInt } from 'node:crypto'
import { base32Decode, totpCode, totpStep } from '@nyx-os/auth'
import type { CredentialsVault, SettingsStore } from '@nyx-os/kernel'

export interface SavedLogin {
  readonly id: string
  /** The host of the page where it is used, such as `github.com`. */
  readonly site: string
  /** The exact origin when the shorter site shown in Settings omits part of the host. */
  readonly origin?: string
  /** Other pages where the owner allowed it, such as `accounts.google.com` for `google.com`. */
  readonly alsoAt?: readonly string[]
  readonly user: string
  readonly hasCode: boolean
  /** She made the account herself. */
  readonly isHers?: boolean
  readonly savedAt: number
}
export interface LoginSecrets { readonly password: string, readonly code: string | undefined }
export class LoginError extends Error {}

const SETTING = 'websiteLogins'
const USED = 'websitesOfOwner'
const passwordName = (id: string): string => `LOGIN_${id.toUpperCase()}_PASSWORD`
const codeName = (id: string): string => `LOGIN_${id.toUpperCase()}_CODE`
const bare = (host: string): string => host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '')

/** Where anybody can have a name of their own, so two names there belong to two people. */
const SHARED = /(?:^|\.)(?:github|gitlab|bitbucket)\.io$|(?:^|\.)(?:pages|workers|web|netlify|vercel|fly|deno|glitch|now)\.(?:app|dev|me|sh)$|(?:^|\.)(?:blogspot|herokuapp|appspot|cloudfront|wordpress|weebly|wixsite|myshopify|firebaseapp|tumblr|substack)\.(?:com|net)$/
/** The part of a host that belongs to one owner: `mail.example.co.uk` and `example.co.uk` do, and two shops at one builder don't. */
export function domainOf(host: string): string {
  const labels = bare(host).split('.')
  if (/^[\d.]+$|:/.test(host)) return host
  const isDouble = /^(?:com?|org|net|gov|ac|edu|gob|or|ne|go|in)$/.test(labels.at(-2) ?? '') && (labels.at(-1) ?? '').length === 2
  return labels.slice(isDouble || SHARED.test(labels.slice(-2).join('.')) ? -3 : -2).join('.')
}

/** What a search finds is there for everybody, also when the owner helped her past a check there. */
const isLookup = (host: string, path: string): boolean => /^\/(?:$|\?|(?:search|webhp|s|images|imgres|sorry|url|html|web|videos|news|ml|m)(?:[/?]|$))/.test(path) && /^(?:(?:www\.)?google\.(?:com?\.)?[a-z]{2,3}|(?:www\.)?bing\.com|(?:html\.|www\.)?duckduckgo\.com|search\.brave\.com|search\.yahoo\.com|www\.baidu\.com|(?:www\.)?ecosia\.org|(?:www\.)?startpage\.com|consent\.google\.[a-z.]+)$/.test(host.toLowerCase())

/** The host of what an owner types: an address, or only the name of the site. */
function addressOf(address: string): URL {
  const text = address.trim()
  const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`)
  if (url === null || url.username || url.password || !/^https?:$/.test(url.protocol) || (!url.hostname.includes('.') && url.hostname !== 'localhost')) throw new LoginError('Type the address of the page where you sign in, such as github.com/login.')
  return url
}

export function siteOf(address: string): string { return bare(addressOf(address).hostname) }

/** A bare saved hostname always denotes the default HTTPS origin. Keep explicit ports and local HTTP distinct. */
export function loginSite(url: URL): string { return url.protocol === 'https:' ? url.host : url.origin }

function checkedAddress(address: string): URL {
  const url = addressOf(address)
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') throw new LoginError("This login isn't for that page without https. Nothing was filled in.")
  return url
}

function originOf(login: SavedLogin): string { return login.origin ?? addressOf(login.site).origin }

/** The key of an authenticator app, as a site shows it: letters in groups, or a whole otpauth:// address. */
function codeKey(text: string): string {
  const key = (/[?&]secret=([^&]+)/i.exec(text)?.[1] ?? text).replace(/[\s-]/g, '').toUpperCase()
  if (key !== '' && (!/^[A-Z2-7]+=*$/.test(key) || base32Decode(key).length < 10)) throw new LoginError('This is no key of an authenticator app. It is the long one that a site shows beside the QR code, and not the six digits.')
  return key
}

export class LoginBook {
  private readonly vault: () => CredentialsVault
  private readonly settings: () => SettingsStore

  private readonly suffix: string

  constructor(vault: () => CredentialsVault, settings: () => SettingsStore, profile = '') {
    if (profile !== '' && !/^[a-f0-9]{64}$/.test(profile)) throw new LoginError('Invalid browser profile.')
    this.suffix = profile === '' ? '' : '_' + profile
    this.vault = vault
    this.settings = settings
  }

  list(): SavedLogin[] {
    const saved = this.settings().get(SETTING + this.suffix)
    return Array.isArray(saved) ? saved as SavedLogin[] : []
  }

  /** Save a new one, or change one by its id. An empty password keeps the old one. */
  save(input: { readonly id?: string, readonly site: string, readonly user: string, readonly password: string, readonly code?: string, readonly isHers?: boolean }): SavedLogin {
    const old = this.list().find(login => login.id === input.id)
    if (input.id !== undefined && !old) throw new LoginError('That login is not available in this browser profile.')
    // Settings sends the short label back when only the username or password changes.
    const url = checkedAddress(old?.site === input.site && old.origin ? old.origin : input.site)
    const site = url.protocol === 'https:' ? bare(url.hostname) + (url.port ? `:${url.port}` : '') : url.origin
    const moved = old !== undefined && originOf(old) !== url.origin
    const user = input.user.trim().slice(0, 200)
    if (input.password === '' && old === undefined) throw new LoginError('The password is missing.')
    if (input.password.length > 500) throw new LoginError('This password is too long.')
    // What belongs to one site must not travel along to another.
    if (moved && input.password === '') throw new LoginError('For another site, type the password again.')
    const id = old?.id ?? randomBytes(5).toString('hex')
    const code = input.code === undefined ? undefined : codeKey(input.code)
    if (input.password !== '') this.vault().setSecret(passwordName(id + this.suffix), input.password)
    if (code !== undefined && code !== '') this.vault().setSecret(codeName(id + this.suffix), code)
    else if (code === '' || moved) this.vault().deleteSecret(codeName(id + this.suffix))
    const login: SavedLogin = {
      id, site, user, savedAt: Date.now(), hasCode: this.vault().has(codeName(id + this.suffix)),
      ...(site === loginSite(url) ? {} : { origin: url.origin }),
      ...(!moved && old?.alsoAt !== undefined ? { alsoAt: old.alsoAt } : {}),
      ...(input.isHers === true || old?.isHers === true ? { isHers: true } : {}),
    }
    this.settings().set(SETTING + this.suffix, [...this.list().filter(item => item.id !== id), login])
    return login
  }

  remove(id: string): void {
    if (!this.list().some(login => login.id === id)) return
    this.settings().set(SETTING + this.suffix, this.list().filter(login => login.id !== id))
    this.vault().deleteSecret(passwordName(id + this.suffix))
    this.vault().deleteSecret(codeName(id + this.suffix))
  }

  /** The owner allowed this login on one more page. */
  allowAt(id: string, host: string): void {
    const site = loginSite(checkedAddress(host))
    this.settings().set(SETTING + this.suffix, this.list().map(login => login.id === id ? { ...login, alsoAt: [...new Set([...login.alsoAt ?? [], site])] } : login))
  }

  isFor(login: SavedLogin, address: string): boolean {
    try {
      const page = checkedAddress(address)
      return originOf(login) === page.origin || login.alsoAt?.includes(loginSite(page)) === true
    } catch { return false }
  }

  /** The owner used this site in her browser with their own hands, so they may be signed in there. */
  noteUse(host: string, path = '/'): void {
    if (isLookup(host, path)) return
    const site = domainOf(host)
    const known = this.used()
    if (site !== '' && !known.includes(site)) this.settings().set(USED + this.suffix, [...known, site].slice(-500))
  }
  /** They used it, or saved a login for it: whoever signs in at accounts.example.com is signed in at mail.example.com too. */
  isUsedByOwner(host: string, path = '/'): boolean {
    const site = domainOf(host)
    const sameSite = (at: string) => domainOf(URL.parse(at.startsWith('http://') ? at : `https://${at}`)?.hostname ?? '') === site
    return !isLookup(host, path) && site !== '' && (this.used().includes(site) || this.list().some(login => login.isHers !== true && [login.site, ...login.alsoAt ?? []].some(sameSite)))
  }
  private used(): string[] {
    const saved = this.settings().get(USED + this.suffix)
    return Array.isArray(saved) ? saved as string[] : []
  }

  /** Whether this is one of the saved passwords, wherever it turned up. */
  isPassword(words: string): boolean { return words !== '' && this.list().some(login => this.vault().resolve(passwordName(login.id + this.suffix)) === words) }

  /** Only the server compares saved passwords. Never hand the page a list of secrets. */
  maskPasswords(text: string, extra: readonly string[] = []): string {
    const saved = this.list().map(login => this.vault().resolve(passwordName(login.id + this.suffix)) ?? '')
    for (const value of [...saved, ...extra].sort((a, b) => b.length - a.length)) {
      if (value && text.includes(value)) text = text.replaceAll(value, '•••')
    }
    return text
  }

  secrets(id: string): LoginSecrets {
    if (!this.list().some(login => login.id === id)) return { password: '', code: undefined }
    const code = this.vault().resolve(codeName(id + this.suffix))
    return { password: this.vault().resolve(passwordName(id + this.suffix)) ?? '', code: code === undefined || code === '' ? undefined : totpCode(code, totpStep()) }
  }
}

/** Long enough that nobody guesses it, with a sign of each kind that sites ask for, and none that is easily mistaken. */
export function makePassword(): string {
  const kinds = ['abcdefghijkmnpqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', '!#%+-_=?']
  const signs = kinds.flatMap(kind => [pick(kind), pick(kind)])
  while (signs.length < 20) signs.push(pick(kinds[randomInt(3)] ?? ''))
  for (let i = signs.length - 1; i > 0; i -= 1) { const j = randomInt(i + 1); [signs[i], signs[j]] = [signs[j] ?? '', signs[i] ?? ''] }
  return signs.join('')
}
const pick = (from: string): string => from[randomInt(from.length)] ?? 'x'
