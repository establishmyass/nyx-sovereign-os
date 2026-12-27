/**
 * The coding agents that she can work with. Each is its maker's own program, started as its maker says, and it speaks
 * the Agent Client Protocol. A new one is a new entry here.
 * @module @nyx-os/adapters/coding/agents
 */

import type { CodingAgent } from '@nyx-os/slots'
import { openAcp } from './acp.ts'

/** Fetch a program from npm and run it. The number is the one in the protocol's own list of agents. */
const fetched = (name: string, ...args: string[]): { readonly command: string, readonly args: readonly string[] } => ({ command: 'npx', args: ['-y', name, ...args] })
/** Some sign-ins only speak with somebody at a terminal. */
const atTerminal = ({ command, args }: { readonly command: string, readonly args: readonly string[] }): { readonly command: string, readonly args: readonly string[] } => ({ command: 'script', args: ['-qefc', [command, ...args].join(' '), '/dev/null'] })

const CLAUDE = '@agentclientprotocol/claude-agent-acp@0.119.2'
const CODEX = '@agentclientprotocol/codex-acp@2.18.0'
const GEMINI = '@google/gemini-cli@0.74.1'

export const claudeCode: CodingAgent = {
  id: 'claude', name: 'Claude Code', company: 'Anthropic',
  key: { name: 'CODING_CLAUDE_KEY', label: 'Claude Code (key of the Anthropic API)', about: 'Lets Claude Code work on your projects. You pay Anthropic for what it uses.', page: 'https://platform.claude.com/settings/keys' },
  signIn: { plan: 'Claude plan', sites: ['claude.ai', 'claude.com', 'anthropic.com'], env: { NO_BROWSER: '1' }, ...atTerminal(fetched(CLAUDE, '--cli', 'auth', 'login', '--claudeai')) },
  provider: { origin: 'https://api.anthropic.com', paths: ['/v1/'], header: 'x-api-key' },
  open: place => openAcp({
    ...fetched(CLAUDE), env: place.key === '' ? {} : { ANTHROPIC_API_KEY: place.key, ...(place.keyAddress === '' ? {} : { ANTHROPIC_BASE_URL: place.keyAddress }) }, mode: 'default',
    // It counts its money only at the end, so it has to know the limit itself. And a project can hold settings that let
    // it go ahead without a question. "Ask" weighs more than those.
    more: { claudeCode: { options: { settings: { permissions: { ask: ['Bash', 'WebFetch'] } }, ...(place.key === '' ? {} : { maxBudgetUsd: place.usd }) } } },
  }, place),
}

export const codex: CodingAgent = {
  id: 'codex', name: 'Codex', company: 'OpenAI',
  key: { name: 'CODING_CODEX_KEY', label: 'Codex (key of the OpenAI API)', about: 'Lets Codex work on your projects. You pay OpenAI for what it uses.', page: 'https://platform.openai.com/api-keys' },
  signIn: { plan: 'ChatGPT plan', sites: ['openai.com', 'chatgpt.com'], env: { NO_BROWSER: '1' }, ...atTerminal(fetched('@openai/codex', 'login', '--device-auth')) },
  provider: { origin: 'https://api.openai.com', paths: ['/v1/'], header: 'authorization' },
  open: place => openAcp({
    ...fetched(CODEX), keyMethod: 'api-key',
    // The walls around it are those of its user in her workspace. A second wall inside of them often can't be built.
    env: { NO_BROWSER: '1', CODEX_ACP_EXTERNAL_SANDBOX: 'true', INITIAL_AGENT_MODE: 'external-sandbox', ...(place.key === '' ? {} : { CODEX_API_KEY: place.key }), ...(place.keyAddress === '' ? {} : { CODEX_CONFIG: JSON.stringify({ openai_base_url: `${place.keyAddress}/v1` }) }) },
  }, place),
}

/** Google allows its own sign-in only inside of its own apps, so this one takes a key. */
export const gemini: CodingAgent = {
  id: 'gemini', name: 'Gemini CLI', company: 'Google',
  key: { name: 'CODING_GEMINI_KEY', label: 'Gemini CLI (key of the Gemini API)', about: 'Lets Gemini CLI work on your projects. You pay Google for what it uses.', page: 'https://aistudio.google.com/apikey' },
  provider: { origin: 'https://generativelanguage.googleapis.com', paths: ['/v1/', '/v1beta/', '/v1alpha/'], header: 'x-goog-api-key' },
  open: place => openAcp({ ...fetched(GEMINI, '--acp'), env: { GEMINI_API_KEY: place.key, ...(place.keyAddress === '' ? {} : { GOOGLE_GEMINI_BASE_URL: place.keyAddress }) }, keyMethod: 'gemini-api-key', mode: 'default' }, place),
}

export const CODING_AGENTS: readonly CodingAgent[] = [claudeCode, codex, gemini]
