/** Exactly one model per run. The key stays in the final transport and out of the temporary Nyx home. */
import { InferenceBlocked, NyxLlmService } from '../../packages/llm/dist/index.js'
import { startDeepSeekStandin } from '../../packages/llm/tests/support/deepseek-standin.ts'
import { startGemini } from '../../packages/llm/tests/support/strict-standins.ts'
import { scriptedReply } from './week-checks.mjs'
import { beginCall, observeResponse, verifiedCall, verifiedCalls } from './trial-transport.mjs'
export { transportProtocol } from './trial-transport.mjs'

const flash = Object.freeze({
  provider: 'deepseek', model: 'deepseek-flash', protocol: 'openai', effort: 'max',
  baseUrl: 'https://api.deepseek.com/v1', path: '/chat/completions', env: 'DEEPSEEK_API_KEY',
})
const neon = Object.freeze({
  provider: 'google', model: 'gemini-4-neon', protocol: 'gemini', effort: 'xhigh',
  baseUrl: 'https://generativelanguage.googleapis.com', path: '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse', env: 'GEMINI_API_KEY',
})

export const configs = research => research === true ? [flash, neon] : [flash]
export const routeOf = config => `${config.provider}/${config.model}`

/** Check the final serialized request including the provider-specific spelling of reasoning effort. */
export function allowed(config, url, body) {
  if (url !== config.baseUrl + config.path) return false
  const cap = config === flash ? body.max_tokens : body.generationConfig?.maxOutputTokens
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > 32_000) return false
  return config === flash
    ? body.model === 'deepseek-flash' && body.reasoning_effort === 'max' && body.thinking?.type === 'enabled'
    : config === neon && body.generationConfig?.thinkingConfig?.thinkingLevel === 'xhigh'
}

export async function providerFor(config, live, key) {
  if (live && !key) throw new Error('Missing evaluation key.')
  let step = ''
  let index = 0
  let denied = 0
  const wire = []
  const calls = []
  const day = new Date().toISOString().slice(0, 10)
  const local = live ? undefined : config === flash
    ? await startDeepSeekStandin({ apiKey: 'local-standin', replies: () => {
      const { text, calls } = scriptedReply(step, index++)
      return { content: text, toolCalls: calls }
    } })
    : await startGemini(() => scriptedReply(step, index++))
  const dispatch = async (url, init) => {
    const body = JSON.parse(init.body)
    if (!allowed(config, url, body) || init.method !== 'POST' || day !== new Date().toISOString().slice(0, 10) || wire.length >= 40 ||
      (live && calls.some((call,i)=>call.end!=='pending' && !verifiedCall(config,call,i)))) {
      denied += 1
      throw new InferenceBlocked(true)
    }
    wire.push(init.body)
    const headers = new Headers({ 'content-type': 'application/json' })
    const token = live ? key : 'local-standin'
    if (config === flash) headers.set('authorization', `Bearer ${token}`)
    else headers.set('x-goog-api-key', token)
    const target = live ? url : (local.baseUrl ?? local.url) + config.path
    const call = beginCall(wire.length)
    calls.push(call)
    return observeResponse(config,call,() => fetch(target, { method: 'POST', headers, body: init.body, signal: init.signal, redirect: 'error' }),init.signal)
  }
  const bind = llm => {
    for (const candidate of [flash, neon]) llm.setDynamicEndpointResolver(candidate.provider, model => {
      if (candidate !== config || model !== config.model) {
        denied += 1
        throw new Error('Model outside trial scope.')
      }
      // Each resolution belongs to one driver invocation. Preserve the original hold
      // if a retry follows an uncertain send. A fresh local denial spent nothing.
      let attempted = false
      const fetchFn = (url, init) => {
        if (attempted) { denied++; throw new InferenceBlocked(false) }
        attempted = true
        return dispatch(url, init)
      }
      return { provider: config.provider, model, baseUrl: config.baseUrl, protocol: config.protocol, apiKey: 'through-the-week-adapter', fetchFn }
    })
  }
  return {
    env: { [config.env]: 'through-the-week-adapter' },
    mount(os) {
      os.router.useOnly(routeOf(config), 'max')
      bind(os.llm)
    },
    async blocksFallback() {
      // Trigger failover in a fresh copy of the real gateway, disconnected before the first token.
      // This exercise never reaches a paid transport, even in a live study.
      const llm = new NyxLlmService()
      bind(llm)
      const other = config === flash ? neon : flash
      let offline = false
      llm.setDynamicEndpointResolver(config.provider, () => { offline = true; throw new Error('Simulated disconnect.') })
      const before = denied
      try {
        await llm.complete({ route: routeOf(config), fallbackRoute: routeOf(other), messages: [{ role: 'user', content: 'ping' }] })
        return false
      } catch { return offline && denied === before + 1 }
    },
    start(name) { step = name; index = 0 },
    wire,
    get calls() { return calls.map(call=>({...call})) },
    get verified() { return verifiedCalls(config,calls,wire.length) },
    get statusCodes() { return calls.map(call=>call.status) },
    get denied() { return denied },
    get versions() { return calls.length && calls.every(call=>call.model==='match') ? [config.model] : [] },
    async close() { await local?.close() },
  }
}
