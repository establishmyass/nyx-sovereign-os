/**
 * Stands between her and the real AI model during a trial day. Only this program knows the key: she gets a word that
 * opens nothing anywhere else. It adds up what each request costs, and says no to the next one when the limit is reached.
 * Requests that she sends again count like any other, because all of them come through here.
 *
 *   NYX_TEST_KEY=... node scripts/try-day/meter.mjs <folder for its notes> <limit in dollars> [--try]
 *
 * With --try it asks the model for one word, says whether that worked, and ends.
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { estimateUsageCostUsd, resolveModelPricing } from '../../packages/router/dist/index.js'

const [folder = '/meter', limit = '0.5', mode = ''] = process.argv.slice(2)
const limitUsd = Number(limit)
const key = (process.env.NYX_TEST_KEY ?? '').trim()
delete process.env.NYX_TEST_KEY
/** Another address is only for a test of the meter itself. */
const PROVIDER = process.env.METER_PROVIDER ?? 'https://api.deepseek.com'
/** What she has to say instead of a key. */
const PASS = 'through-the-meter'
/** Nobody needs more than this in one day. A loop would. */
const MOST_REQUESTS = 250

if (!(limitUsd > 0 && limitUsd <= 1)) throw new Error('The limit is an amount up to 1 dollar.')
if (key === '') {
  console.error('There is no key. The secret NYX_TEST_KEY is empty, or this run is not allowed to read it.')
  process.exit(1)
}

/** Nothing that is written down or printed may hold the key, whatever a provider sends back. @param {string} words */
const clean = words => words.replaceAll(key, '[key]').replaceAll(/sk-[\w-]{8,}/g, '[key]')
/** @param {string} body */
const ask = body => fetch(`${PROVIDER}/chat/completions`, {
  method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(600_000),
})

if (mode === '--try') {
  const response = await ask(JSON.stringify({ model: 'deepseek-flash', reasoning_effort: 'max', thinking: { type: 'enabled' }, max_tokens: 200, messages: [{ role: 'user', content: 'Answer with one word: ready' }] }))
  const text = await response.text()
  let words = text
  try {
    const data = JSON.parse(text)
    words = data.error?.message ?? `${data.choices?.[0]?.message?.content ?? ''} (${data.model}, ${data.usage?.total_tokens} tokens)`
  } catch {
    // Something other than JSON is shown as it came.
  }
  console.log(`DeepSeek says ${response.status}: ${clean(words).slice(0, 300)}`)
  process.exit(response.ok ? 0 : 1)
}

let spentUsd = 0
let count = 0
/** @param {string} model @param {any} usage */
function costOf(model, usage) {
  const cached = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0
  return estimateUsageCostUsd(resolveModelPricing('deepseek', model), (usage.prompt_tokens ?? 0) - cached, usage.completion_tokens ?? 0, cached)
}
const note = () => { writeFileSync(join(folder, 'spent.json'), JSON.stringify({ usd: Number(spentUsd.toFixed(5)), requests: count, limitUsd })) }
note()

const server = createServer({ key: readFileSync(join(folder, 'tls.key')), cert: readFileSync(join(folder, 'tls.crt')) }, (request, response) => {
  /** @type {Buffer[]} */
  const chunks = []
  let bytes = 0
  request.on('data', (chunk) => {
    bytes += chunk.length
    if (bytes > 4 * 1024 ** 2) { if (!response.headersSent) response.writeHead(413).end(); return }
    chunks.push(chunk)
  })
  request.on('end', async () => {
    if (response.headersSent) return
    const refuse = (/** @type {number} */ status, /** @type {string} */ message) => { response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message } })) }
    if (request.headers.authorization !== `Bearer ${PASS}`) { refuse(401, 'Authentication Fails'); return }
    if (request.method !== 'POST' || !['/chat/completions', '/v1/chat/completions'].includes(request.url ?? '')) { refuse(404, 'Only answers of the model come through here.'); return }
    if (spentUsd >= limitUsd || count >= MOST_REQUESTS) { refuse(402, `Insufficient Balance. The limit of this trial day is reached: ${spentUsd.toFixed(3)} dollars, ${count} requests.`); return }
    count += 1
    const number = String(count).padStart(3, '0')
    let input
    try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { refuse(400, 'Invalid request.'); return }
    if (input?.model !== 'deepseek-flash') { refuse(400, 'Only DeepSeek Flash may run in a trial.'); return }
    const model = input.model
    const max = Number(input.max_tokens ?? 8192)
    if (!Number.isSafeInteger(max) || max < 1 || max > 65536 || (input.n ?? 1) !== 1 || input.max_completion_tokens !== undefined) { refuse(400, 'Invalid output limit.'); return }
    const body = JSON.stringify({ ...input, max_tokens: max, reasoning_effort: 'max', thinking: { type: 'enabled' } })
    writeFileSync(join(folder, `${number}-asked.json`), clean(body))
    // Until the provider says what it was, a request counts as if nothing of it had been read before.
    const guess = costOf(model, { prompt_tokens: Buffer.byteLength(body), completion_tokens: max })
    if (!Number.isFinite(guess) || guess <= 0 || spentUsd + guess > limitUsd) { refuse(402, 'Not enough trial budget.'); return }
    spentUsd += guess
    const startedAt = Date.now()
    const reader = new TextDecoder()
    let answer = ''
    let status = 0
    try {
      const upstream = await ask(body)
      status = upstream.status
      response.writeHead(status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
      for await (const part of upstream.body ?? []) {
        answer += reader.decode(part, { stream: true })
        response.write(part)
      }
    } catch (error) {
      if (!response.headersSent) refuse(502, 'The provider did not answer.')
      answer += `\n[broke off: ${error instanceof Error ? error.message : String(error)}]`
    }
    response.end()
    const usage = [...answer.matchAll(/"usage":(\{(?:[^{}]|\{[^{}]*\})*\})/g)].at(-1)?.[1]
    const cost = status >= 400 ? 0 : usage === undefined ? guess : costOf(model, JSON.parse(usage))
    spentUsd += cost - guess
    writeFileSync(join(folder, `${number}-answered.txt`), clean(answer))
    appendFileSync(join(folder, 'requests.csv'), `${number};${model};${status};${((Date.now() - startedAt) / 1000).toFixed(1)}s;${body.length} characters;${cost.toFixed(6)} dollars;${usage ?? ''}\n`)
    note()
  })
})
server.listen(Number(process.env.METER_PORT ?? 443), '0.0.0.0', () => { console.log(`The meter runs. It stops at ${limitUsd} dollars.`) })
