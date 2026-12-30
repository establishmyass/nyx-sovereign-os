/**
 * Claude and Codex use the ACP project's adapters. Antigravity speaks ACP directly.
 * @module @nyx-os/adapters/coding/agents
 */

import type { AgentAtWork, AgentPlace, CodingAgent, ProgramCall } from '@nyx-os/slots'
import { openAcp, type AcpOptions } from './acp.ts'
import { agy } from './antigravity.ts'
import { freehandAcp } from './freehand.ts'

/** Fetch a program from npm and run it. The number is the one in the protocol's own list of agents. */
const fetched = (name: string, ...args: string[]): { readonly command: string, readonly args: readonly string[] } => ({ command: 'npx', args: ['-y', name, ...args] })
/** Some sign-ins only speak with somebody at a terminal. */
const atTerminal = ({ command, args }: { readonly command: string, readonly args: readonly string[] }): { readonly command: string, readonly args: readonly string[] } => ({ command: 'script', args: ['--echo', 'never', '-qefc', [command, ...args].join(' '), '/dev/null'] })

async function start(options: AcpOptions, place: AgentPlace): Promise<AgentAtWork> {
  if (place.key && !place.keyAddress) throw new Error('This agent requires the metered provider address.')
  return openAcp(options, place)
}

const CLAUDE = '@agentclientprotocol/claude-agent-acp@0.119.2'
const CODEX = '@agentclientprotocol/codex-acp@2.18.0'
const CODEX_CLI = '@openai/codex@0.180.0'
const GEMINI = '@google/gemini-cli@0.74.1'

const anthropic: NonNullable<CodingAgent['provider']> = {
  origin: 'https://api.anthropic.com', header: 'x-api-key',
  allows: (method, path) => method === 'GET' ? path === '/v1/models'
    : method === 'POST' && ['/v1/messages', '/v1/messages/count_tokens'].includes(path),
}

export const claudeCode: CodingAgent = {
  id: 'claude', name: 'Claude Code', company: 'Anthropic',
  key: { name: 'CODING_CLAUDE_KEY', label: 'Claude Code (key of the Anthropic API)', about: 'Standard text requests to listed Claude models only. Nyx meters each request and enforces any job limit you set.', page: 'https://platform.claude.com/settings/keys' },
  signIn: { plan: 'Claude plan', sites: ['claude.ai', 'claude.com', 'anthropic.com'], env: { NO_BROWSER: '1' }, ...atTerminal(fetched(CLAUDE, '--cli', 'auth', 'login')) },
  provider: anthropic,
  open: place => start({
    ...fetched(CLAUDE), env: place.key === '' ? {} : { ANTHROPIC_API_KEY: place.key, ...(place.keyAddress === '' ? {} : { ANTHROPIC_BASE_URL: place.keyAddress }) }, mode: 'default',
    // Keep the CLI's own limit in addition to the independent reservation in Nyx.
    // "Ask" overrides permissions from the project's settings.
    more: { claudeCode: { options: { settings: { permissions: { ask: ['Bash', 'WebFetch'] } }, ...(place.key === '' || place.usd === undefined ? {} : { maxBudgetUsd: place.usd }) } } },
  }, place),
}

export const codex: CodingAgent = {
  id: 'codex', name: 'Codex', company: 'OpenAI',
  key: { name: 'CODING_CODEX_KEY', label: 'Codex (key of the OpenAI API)', about: 'Standard Responses API text requests to listed models only. Nyx meters each request and enforces any job limit you set.', page: 'https://platform.openai.com/api-keys' },
  signIn: { plan: 'ChatGPT plan', sites: ['openai.com', 'chatgpt.com'], env: { NO_BROWSER: '1' }, ...atTerminal(fetched(CODEX_CLI, 'login', '--device-auth')) },
  provider: {
    origin: 'https://api.openai.com', header: 'authorization',
    allows: (method, path) => method === 'GET' ? path === '/v1/models'
      : method === 'POST' && ['/v1/responses', '/v1/responses/compact', '/v1/chat/completions'].includes(path),
  },
  open: place => start({
    ...fetched(CODEX), keyMethod: 'api-key',
    // The walls around it are those of its user in the workspace. A second wall inside of them often can't be built.
    env: { NO_BROWSER: '1', CODEX_ACP_EXTERNAL_SANDBOX: 'true', INITIAL_AGENT_MODE: 'external-sandbox', ...(place.key === '' ? {} : { CODEX_API_KEY: place.key }), ...(place.keyAddress === '' ? {} : { CODEX_CONFIG: JSON.stringify({ openai_base_url: `${place.keyAddress}/v1` }) }) },
  }, place),
}

const google: NonNullable<CodingAgent['provider']> = {
  origin: 'https://generativelanguage.googleapis.com', header: 'x-goog-api-key',
  allows: (method, path) => method === 'GET' ? /^\/v1(?:beta|alpha)?\/models(?:\/[\w.-]+)?$/.test(path)
    : method === 'POST' && /^\/v1(?:beta|alpha)?\/models\/[\w.-]+:(?:generateContent|streamGenerateContent|countTokens)$/.test(path),
}

/** https://antigravity.google/docs/ide/extensions/acp/ documents the stdio command and authentication methods. */
export const antigravity: CodingAgent = {
  id: 'antigravity', name: 'Antigravity', company: 'Google',
  key: { name: 'CODING_ANTIGRAVITY_KEY', label: 'Antigravity (key of the Gemini API)', about: 'Standard text requests to listed Gemini models only. Nyx meters each request and enforces any job limit you set.', page: 'https://aistudio.google.com/apikey' },
  signIn: { plan: 'Google account', sites: ['accounts.google.com', 'antigravity.google'], ...agy('login') },
  provider: google,
  open: place => start({
    ...agy('acp'), mode: 'default', keyMethod: 'gemini-api-key',
    env: place.key === '' ? {} : { GEMINI_API_KEY: place.key, GOOGLE_GEMINI_BASE_URL: place.keyAddress },
  }, place),
}

/** Microsoft FreeHand ACP harness (MIT), sandboxed by Nyx's isolated workspace UID, parcel review, and metered proxy. */
export const freehand: CodingAgent = {
  id: 'freehand', name: 'FreeHand', company: 'Anthropic',
  key: { name: 'CODING_FREEHAND_KEY', label: 'FreeHand (key of the Anthropic API)', about: 'Microsoft FreeHand ACP harness using standard Anthropic Claude requests. Nyx meters each request and enforces any job limit you set.', page: 'https://platform.claude.com/settings/keys' },
  provider: anthropic,
  open: place => start({
    ...freehandAcp(),
    // FreeHand ACP v1 exposes no permission mode selector; Nyx enforces workspace UID isolation and parcel review externally.
    env: { FREEHAND_NO_UPDATE_CHECK: '1', ...(place.key === '' ? {} : { ANTHROPIC_API_KEY: place.key, ...(place.keyAddress === '' ? {} : { ANTHROPIC_BASE_URL: place.keyAddress }) }) },
  }, place),
}

/** Retain old credentials, project approvals and jobs on their original adapter. */
export const legacyGemini: CodingAgent = {
  id: 'gemini', name: 'Gemini CLI', company: 'Google',
  key: { name: 'CODING_GEMINI_KEY', label: 'Gemini CLI (key of the Gemini API)', about: 'Standard text requests to listed Gemini models only. Nyx meters each request and enforces any job limit you set.', page: 'https://aistudio.google.com/apikey' },
  provider: google,
  open: place => start({ ...fetched(GEMINI, '--acp'), env: { GEMINI_API_KEY: place.key, ...(place.keyAddress === '' ? {} : { GOOGLE_GEMINI_BASE_URL: place.keyAddress }) }, keyMethod: 'gemini-api-key', mode: 'default' }, place),
}

export const CODING_AGENTS: readonly CodingAgent[] = [claudeCode, codex, antigravity, freehand]

/**
 * Build an isolated `ProgramCall` for running an unmodified official vendor CLI
 * in headless subscription-plan mode, explicitly stripping API-billing env vars.
 */
export function cliPlanCommand(
  vendor: 'claude' | 'codex' | 'antigravity',
  invocation: {
    readonly args: readonly string[]
    readonly env: Readonly<Record<string, string>>
    readonly unsetEnv: readonly string[]
  },
  options: { readonly binaryOverride?: string; readonly preferSystemBinary?: boolean } = {},
): ProgramCall {
  const unsetFlags = invocation.unsetEnv.flatMap(name => ['-u', name])
  const wrapEnv = (command: string, args: readonly string[], extraEnv: Readonly<Record<string, string>> = {}): ProgramCall => ({
    command: '/usr/bin/env',
    args: [...unsetFlags, command, ...args],
    env: { ...extraEnv, ...invocation.env },
  })
  const override = options.binaryOverride?.trim() ?? ''
  if (override.length > 0) {
    return wrapEnv(override, invocation.args)
  }
  if (vendor === 'claude') {
    const script = `if command -v claude >/dev/null 2>&1; then exec claude "$@"; else exec npx -y ${CLAUDE} --cli "$@"; fi`
    return wrapEnv('/bin/sh', ['-c', script, 'claude', ...invocation.args])
  }
  if (vendor === 'codex') {
    const script = `if command -v codex >/dev/null 2>&1; then exec codex "$@"; else exec npx -y ${CODEX_CLI} "$@"; fi`
    return wrapEnv('/bin/sh', ['-c', script, 'codex', ...invocation.args])
  }
  if (options.preferSystemBinary === true) {
    const script = 'if command -v agy >/dev/null 2>&1; then exec agy "$@"; else exec antigravity "$@"; fi'
    return wrapEnv('/bin/sh', ['-c', script, 'antigravity', ...invocation.args])
  }
  const base = agy('headless', invocation.args)
  return wrapEnv(base.command, base.args, base.env)
}
