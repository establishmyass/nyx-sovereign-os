/**
 * Validation, secret-reference interpolation, POSIX escaping, and sandboxed execution
 * for Sovereign Forge `http-json` and `shell-template` tools.
 * @module @nyx-os/forge/executor
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { NyxError, guardedFetch, isBlockedPrivateIp, isHostersOwn, isLocalHost } from '@nyx-os/kernel'
import { detectEmbeddedSecret } from '@nyx-os/memory'
import { matchCatastrophicBlock, redactSecrets } from '@nyx-os/sentinel'
import type {
  ForgedExecutionResult,
  ForgedToolInput,
  ForgedToolRecord,
  HttpJsonToolSpec,
  ShellTemplateToolSpec,
} from './types.ts'

const execFileAsync = promisify(execFile)

/** Required naming grammar for dynamically forged tools to prevent shadowing built-ins. */
export const FORGED_TOOL_NAME_PATTERN = /^custom_[a-z][a-z0-9_]{2,48}$/

const PARAM_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/
const SECRET_REF_TOKEN = /\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/g
const PARAM_TOKEN = /\{\{([a-zA-Z][a-zA-Z0-9_]{0,31})\}\}/g
/** Both kinds of blanks at once, so that what fills one is never read as another one. */
const BLANK = /\{\{(?:secret:([A-Za-z_][A-Za-z0-9_]*)|([a-zA-Z][a-zA-Z0-9_]{0,31}))\}\}/g
const MAX_REDIRECTS = 5
const NO_KEY_IN_COMMANDS = 'A command can\'t hold a key, because everything that runs beside it could read it. Make it a call to the web service instead (http-json), where the key only goes to that address.'
const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

/** Raised when a forged tool definition violates naming, security, or schema constraints. */
export class ForgeValidationError extends NyxError {
  constructor(message: string) {
    super(message, 'FORGE_VALIDATION_ERROR')
  }
}

/** Raised when a forged tool executes with a missing secret, disallowed protocol, or unsafe command. */
export class ForgeExecutionError extends NyxError {
  constructor(message: string) {
    super(message, 'FORGE_EXECUTION_ERROR')
  }
}

/** Function resolving a credential reference name (e.g. `GITHUB_TOKEN`) at execution time. */
export type SecretResolver = (name: string) => Promise<string | undefined>

/** Optional runtime controls for executing a forged tool. */
export interface ExecuteForgedOptions {
  readonly allowShellTemplates: boolean
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly resolveSecret: SecretResolver
  readonly signal?: AbortSignal | undefined
}

/**
 * Quote a scalar string for safe insertion into a POSIX shell command.
 * @param value - untrusted parameter or secret value.
 * @returns single-quoted POSIX-safe shell literal.
 */
export function posixShellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Narrow an unknown spec to `HttpJsonToolSpec` when structurally valid.
 * @param kind - declared tool kind.
 * @param spec - candidate spec object.
 * @returns `true` if `spec` is an `HttpJsonToolSpec`.
 */
export function isHttpJsonSpec(kind: string, spec: unknown): spec is HttpJsonToolSpec {
  if (kind !== 'http-json' || typeof spec !== 'object' || spec === null) return false
  const record = spec as { method?: unknown; url?: unknown; headers?: unknown; bodyTemplate?: unknown }
  if (typeof record.method !== 'string' || !ALLOWED_HTTP_METHODS.has(record.method)) return false
  if (typeof record.url !== 'string' || record.url.trim().length === 0) return false
  if (record.headers !== undefined && (typeof record.headers !== 'object' || record.headers === null || Array.isArray(record.headers))) {
    return false
  }
  if (record.bodyTemplate !== undefined && typeof record.bodyTemplate !== 'string') return false
  return true
}

/**
 * Narrow an unknown spec to `ShellTemplateToolSpec` when structurally valid.
 * @param kind - declared tool kind.
 * @param spec - candidate spec object.
 * @returns `true` if `spec` is a `ShellTemplateToolSpec`.
 */
export function isShellTemplateSpec(kind: string, spec: unknown): spec is ShellTemplateToolSpec {
  if (kind !== 'shell-template' || typeof spec !== 'object' || spec === null) return false
  const record = spec as { command?: unknown; cwd?: unknown }
  if (typeof record.command !== 'string' || record.command.trim().length === 0) return false
  if (record.cwd !== undefined && typeof record.cwd !== 'string') return false
  return true
}

function assertNoEmbeddedSecret(label: string, text: string): void {
  const matched = detectEmbeddedSecret(text)
  if (matched !== undefined) {
    throw new ForgeValidationError(
      `Refused plaintext ${matched} in forged tool ${label}. Use {{secret:ENV_VAR_NAME}} instead.`,
    )
  }
}

/** The names of the keys that a tool uses. */
export function secretsOf(spec: unknown): string[] {
  return [...new Set([...JSON.stringify(spec ?? null).matchAll(SECRET_REF_TOKEN)].map(match => match[1] ?? ''))]
}

/** Where a tool connects to. The owner says yes to this address, so nothing in it can change later. */
export function addressOf(urlTemplate: string): URL {
  const start = /^https?:\/\/[^/?#\\]*/i.exec(urlTemplate.trim())?.[0] ?? ''
  if (start.includes('{{') || start.includes('@')) throw new ForgeValidationError('The address of a tool has to stand there in full, like https://api.example.com. Blanks can come after it.')
  return new URL(start)
}

/** Why the owner has to see a tool before it exists: it gets a key, or it reaches into their own network. */
export function whyAsk(spec: unknown): string | undefined {
  const url = typeof spec === 'object' && spec !== null && 'url' in spec ? String(spec.url) : ''
  if (url === '') return undefined
  let host: string
  try { host = addressOf(url).host } catch { return undefined }
  const keys = secretsOf(spec)
  if (keys.length > 0) return `She wants to make a tool that sends ${keys.join(' and ')} to ${host} each time she uses it.`
  return isLocalHost(new URL(`http://${host}`).hostname) ? `She wants to make a tool that connects to ${host}, inside your own network.` : undefined
}

function validateHttpUrlPattern(urlTemplate: string): void {
  const sanitized = urlTemplate.replace(SECRET_REF_TOKEN, 'SECRET').replace(PARAM_TOKEN, 'PARAM')
  let parsed: URL
  try {
    parsed = new URL(sanitized)
  } catch (error) {
    throw new ForgeValidationError(
      `Invalid http-json URL template: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ForgeValidationError(
      `Disallowed URL protocol "${parsed.protocol}" in forged tool. Only http: and https: are permitted.`,
    )
  }
}

/**
 * Validate naming, schema, secret hygiene, and backend safety rules for a forged tool input.
 * @param input - candidate forged tool definition.
 * @param allowShellTemplates - whether `shell-template` tools are permitted on this host.
 */
export function validateForgedToolInput(input: ForgedToolInput, allowShellTemplates: boolean): void {
  if (!FORGED_TOOL_NAME_PATTERN.test(input.name)) {
    throw new ForgeValidationError(
      `Forged tool name "${input.name}" must match ${String(FORGED_TOOL_NAME_PATTERN)}.`,
    )
  }
  if (input.description.trim().length === 0) {
    throw new ForgeValidationError('Forged tool description must be non-empty.')
  }
  assertNoEmbeddedSecret('description', input.description)

  for (const [paramName, schema] of Object.entries(input.parameters)) {
    if (!PARAM_NAME_PATTERN.test(paramName)) {
      throw new ForgeValidationError(`Invalid parameter name "${paramName}".`)
    }
    if (schema.type !== 'string' && schema.type !== 'number' && schema.type !== 'boolean') {
      throw new ForgeValidationError(`Unsupported parameter type "${String(schema.type)}" for "${paramName}".`)
    }
    if (schema.description !== undefined) {
      assertNoEmbeddedSecret(`parameter.${paramName}`, schema.description)
    }
  }

  if (input.kind === 'http-json') {
    if (!isHttpJsonSpec(input.kind, input.spec)) {
      throw new ForgeValidationError('Invalid http-json tool spec: requires valid method and non-empty url.')
    }
    validateHttpUrlPattern(input.spec.url)
    addressOf(input.spec.url)
    assertNoEmbeddedSecret('spec.url', input.spec.url)
    if (input.spec.headers !== undefined) {
      for (const [key, value] of Object.entries(input.spec.headers)) {
        assertNoEmbeddedSecret(`spec.headers.${key}`, value)
      }
    }
    if (input.spec.bodyTemplate !== undefined) {
      assertNoEmbeddedSecret('spec.bodyTemplate', input.spec.bodyTemplate)
    }
    return
  }

  if (input.kind === 'shell-template') {
    if (!allowShellTemplates) {
      throw new ForgeValidationError('shell-template forged tools are disabled by host configuration.')
    }
    if (!isShellTemplateSpec(input.kind, input.spec)) {
      throw new ForgeValidationError('Invalid shell-template tool spec: requires non-empty command.')
    }
    if (secretsOf(input.spec).length > 0) throw new ForgeValidationError(NO_KEY_IN_COMMANDS)
    assertNoEmbeddedSecret('spec.command', input.spec.command)
    const blocked = matchCatastrophicBlock('bash', input.spec.command)
    if (blocked !== undefined) {
      throw new ForgeValidationError(`Forged shell command blocked by Sentinel guard: ${blocked}`)
    }
    return
  }

  throw new ForgeValidationError(`Unsupported forged tool kind "${String(input.kind)}".`)
}

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, truncated: false }
  return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true }
}

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = redactSecrets(text)
  for (const secret of secrets) {
    if (secret.length >= 4) {
      out = out.replaceAll(secret, '[REDACTED]')
    }
  }
  return out
}

/** Fill the blanks of a template. */
async function fill(
  template: string,
  args: Readonly<Record<string, unknown>>,
  resolveSecret: SecretResolver,
  encodeValue: (raw: unknown) => string,
  encodeSecret: (value: string) => string,
  used: string[],
): Promise<string> {
  const secrets = new Map<string, string>()
  for (const [, name] of template.matchAll(SECRET_REF_TOKEN)) {
    if (name === undefined || secrets.has(name)) continue
    const value = await resolveSecret(name)
    if (value === undefined || value === '') throw new ForgeExecutionError(`There is no key "${name}" for this tool. The owner can add it under Settings, and keys of Nyx herself can't be used.`)
    secrets.set(name, value)
    used.push(value)
  }
  return template.replace(BLANK, (_all, secret: string | undefined, name: string | undefined) => {
    if (secret !== undefined) return encodeSecret(secrets.get(secret) ?? '')
    const raw = Object.hasOwn(args, name ?? '') ? args[name ?? ''] : undefined
    return raw === undefined ? '' : encodeValue(raw)
  })
}

/** A value inside an address. Two dots would lead to another part of the site. */
function inAddress(raw: unknown): string {
  const text = String(raw)
  if (/^\.{1,2}$/.test(text)) throw new ForgeExecutionError(`"${text}" can't stand in an address.`)
  return encodeURIComponent(text)
}

async function executeHttpJson(
  spec: HttpJsonToolSpec,
  args: Readonly<Record<string, unknown>>,
  options: ExecuteForgedOptions,
): Promise<ForgedExecutionResult> {
  const usedSecrets: string[] = []
  const place = addressOf(spec.url)
  const url = new URL(await fill(spec.url.trim(), args, options.resolveSecret, inAddress, encodeURIComponent, usedSecrets))
  if (url.origin !== place.origin) throw new ForgeExecutionError('This tool would connect to another address than the one that it was made for.')

  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(spec.headers ?? {})) {
    headers[key] = await fill(value, args, options.resolveSecret, String, item => item, usedSecrets)
  }

  let body: string | undefined
  if (spec.bodyTemplate !== undefined && spec.method !== 'GET') {
    body = await fill(spec.bodyTemplate, args, options.resolveSecret, raw => JSON.stringify(raw) ?? 'null', item => JSON.stringify(item).slice(1, -1), usedSecrets)
    if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json'
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, options.timeoutMs)
  const onAbort = (): void => { controller.abort() }
  if (options.signal !== undefined) {
    if (options.signal.aborted) controller.abort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
  }

  try {
    // The owner said yes to an address in their own network when the tool was made. Everything else stays outside of it.
    const isBlocked = isLocalHost(url.hostname) ? isHostersOwn : isBlockedPrivateIp
    let response = await guardedFetch(url, { method: spec.method, headers, ...(body === undefined ? {} : { body }), signal: controller.signal }, isBlocked)
    let at = url
    for (let i = 0; i < MAX_REDIRECTS && spec.method === 'GET' && response.status >= 300 && response.status < 400 && response.headers.has('location'); i += 1) {
      at = new URL(response.headers.get('location') ?? '', at)
      // A key goes only where the owner saw that it goes.
      if (at.origin !== url.origin && usedSecrets.length > 0) break
      await response.body?.cancel()
      response = await guardedFetch(at, { headers, signal: controller.signal }, at.origin === url.origin ? isBlocked : isBlockedPrivateIp)
    }
    const rawText = await response.text()
    const scrubbed = scrubSecrets(rawText, usedSecrets)
    const bounded = truncateUtf8Bytes(scrubbed, options.maxResponseBytes)
    return {
      ok: response.ok,
      status: response.status,
      output: bounded.text,
      truncated: bounded.truncated,
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

async function executeShellTemplate(
  spec: ShellTemplateToolSpec,
  args: Readonly<Record<string, unknown>>,
  options: ExecuteForgedOptions,
): Promise<ForgedExecutionResult> {
  if (!options.allowShellTemplates) {
    throw new ForgeExecutionError('shell-template forged tools are disabled by host configuration.')
  }
  // An older version let commands hold keys.
  if (secretsOf(spec).length > 0) throw new ForgeExecutionError(NO_KEY_IN_COMMANDS)
  const finalCommand = await fill(spec.command, args, options.resolveSecret, raw => posixShellQuote(String(raw)), posixShellQuote, [])

  const blocked = matchCatastrophicBlock('bash', finalCommand)
  if (blocked !== undefined) {
    throw new ForgeExecutionError(`Rendered forged shell command blocked by Sentinel guard: ${blocked}`)
  }

  try {
    const { stdout, stderr } = await execFileAsync('bash', ['-c', finalCommand], {
      ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
      env: Object.fromEntries(['PATH', 'HOME', 'LANG', 'TZ', 'TMPDIR'].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
      timeout: options.timeoutMs,
      maxBuffer: Math.max(options.maxResponseBytes * 2, 65536),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const combined = stderr.length > 0 ? `${stdout}\n${stderr}`.trim() : stdout.trim()
    const bounded = truncateUtf8Bytes(redactSecrets(combined), options.maxResponseBytes)
    return { ok: true, status: 0, output: bounded.text, truncated: bounded.truncated }
  } catch (error) {
    const execErr = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown }
    const status = typeof execErr.code === 'number' ? execErr.code : 1
    const stdout = typeof execErr.stdout === 'string' ? execErr.stdout : ''
    const stderr = typeof execErr.stderr === 'string' ? execErr.stderr : ''
    const fallback = typeof execErr.message === 'string' ? execErr.message : String(error)
    const text = [stdout, stderr].filter(part => part.length > 0).join('\n').trim() || fallback
    const bounded = truncateUtf8Bytes(redactSecrets(text), options.maxResponseBytes)
    return { ok: false, status, output: bounded.text, truncated: bounded.truncated }
  }
}

/**
 * Execute a persisted forged tool with secret resolution, bounds checking, and output redaction.
 * @param record - forged tool definition.
 * @param args - caller-supplied parameter map.
 * @param options - host execution bounds and secret resolver.
 * @returns normalized execution result.
 */
export async function executeForgedTool(
  record: ForgedToolRecord,
  args: Readonly<Record<string, unknown>>,
  options: ExecuteForgedOptions,
): Promise<ForgedExecutionResult> {
  if (record.kind === 'http-json' && isHttpJsonSpec(record.kind, record.spec)) {
    return executeHttpJson(record.spec, args, options)
  }
  if (record.kind === 'shell-template' && isShellTemplateSpec(record.kind, record.spec)) {
    return executeShellTemplate(record.spec, args, options)
  }
  throw new ForgeExecutionError(`Stored spec for forged tool "${record.name}" does not match kind "${record.kind}".`)
}
