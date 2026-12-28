import { AsyncLocalStorage } from 'node:async_hooks'
import { beginCall, observeResponse, transportProtocol, verifiedCall } from '../trial-transport.mjs'

// Orchestrator (Nyx Special Edition). Only these two inference endpoints can be used.
export const lead = Object.freeze({
  provider: 'google', protocol: 'gemini', model: 'gemini-4-neon', effort: 'xhigh', key: 'GEMINI_API_KEY',
  url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
  input: 3, cached: 0.15, output: 15,
})
export const worker = Object.freeze({
  provider: 'deepseek', protocol: 'openai', model: 'deepseek-flash', effort: 'max', key: 'DEEPSEEK_API_KEY',
  url: 'https://api.deepseek.com/v1/chat/completions',
  // Use peak rates for estimates regardless of the day.
  input: 0.30, cached: 0.006, output: 1.20,
})
export const route = p => p.provider + '/' + p.model
export const delegation = 'subagent_delegate'
export const ceiling = 0.50
export class Stop extends Error {}
export function check(ok, reason) { if (!ok) throw new Stop(reason) }

export function preflight(p, url, init, limit) {
  check((p === lead || p === worker) && url === p.url && init.method === 'POST', 'Blocked endpoint')
  const body = JSON.parse(init.body)
  // Reapply the actual output cap after Nyx has added its standard reasoning allowance.
  if (p === lead) {
    const cfg = body.generationConfig
    check(cfg?.thinkingConfig?.thinkingLevel === 'xhigh' && !body.model, 'Unexpected Neon request')
    cfg.maxOutputTokens = limit
  } else {
    check(body.model === worker.model && body.reasoning_effort === 'max', 'Blocked executor or effort')
    body.thinking = { type: 'enabled' }
    body.max_tokens = limit
    check(!body.tools?.length, 'Executor cannot delegate')
  }
  return JSON.stringify(body)
}

export function guardRole(req, main, solo = false) {
  const p = req.sessionId === main ? (solo ? worker : lead) :
    !solo && req.sessionId?.startsWith(main + ':sub:') && req.sessionId.split(':').length === 3 ? worker : null
  check(p && req.purpose === 'interactive' && req.route === route(p) &&
    (!req.fallbackRoute || req.fallbackRoute === req.route), 'Unexpected session or model route')
  return p
}

export function estimate(p, {inputTokens, outputTokens, cacheReadTokens}) {
  return (inputTokens * p.input + outputTokens * p.output + cacheReadTokens * p.cached) / 1e6
}

export function reservation(p, payload, limit) {
  // A conservative local estimate, not a provider-enforced dollar limit.
  return ((Buffer.byteLength(payload) + 2048) * p.input + limit * p.output) / 1e6
}

export function acceptTool(req, main) {
  const { task, background } = req.args
  return req.ctx.sessionId === main && req.toolName === delegation && !background &&
    typeof task === 'string' && task.trim().length > 0 && task.length <= 12000
}

// Research-only. A provider may stream a tool call long before the final usage
// block. Do not expose even the first fragment to the agent until the complete
// stream has passed the same checks as the single-model acceptance runner.
async function verifiedResponse(provider, item, index, send, signal) {
  const receipt = item.receipt = beginCall(index + 1)
  const response = await observeResponse(provider, receipt, send, signal, counts => { item.counts = counts })
  item.http = receipt.status
  check(response.ok && receipt.mime === 'sse' && response.body, 'Invalid response envelope')
  const reader = response.body.getReader()
  const buffers = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      check(size <= 4 * 1024 * 1024, 'Research response too large')
      buffers.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  signal.throwIfAborted()
  check(verifiedCall(provider, receipt, index), 'Incomplete model receipt')
  item.reportedModel = provider.model
  return new Response(Buffer.concat(buffers), { headers: { 'content-type': 'text/event-stream' } })
}

export function installRoutes(os, main, transport, report, {limit, maxCalls, maxDelegations, comparison}) {
  // Match a usage event to its own request even when Flash jobs finish out of order.
  const scope = new AsyncLocalStorage()
  const solo = maxDelegations === 0
  let reserved = 0
  const calls = report.calls
  report.transportProtocol = transportProtocol
  const abort = new AbortController()
  const stopped = reason => {
    const error = reason instanceof Stop ? reason : new Stop('Inference failed, no retry or fallback')
    abort.abort(error)
    return error
  }
  os.router.setLearns(false)
  // The router reserves an entire Neon context window before it has the wire payload.
  // This temporary, isolated home must fit that reservation. The smaller per-run limit
  // is checked again on EVERY serialized payload below, before the only transport.
  os.router.setDailyBudget(5)
  // Declare both recipients. The separate session check below limits Neon to the main turn.
  for (const {role} of os.router.listRoleRoutes()) {
    const selected = route(!solo && role === 'coordinator' ? lead : worker)
    os.router.setRoleRoute(role,{primaryRoute:selected,fallbackRoute:selected,isByHand:true,effort:'max'})
  }
  for (const p of [lead,worker]) {
    os.llm.setDynamicEndpointResolver(p.provider, model => {
      check(model === p.model, 'Blocked model substitution')
      return {
        provider:p.provider, model, protocol:p.protocol,
        baseUrl:p === lead ? 'https://generativelanguage.googleapis.com':'https://api.deepseek.com/v1',
        apiKey: 'isolated-transport',
        fetchFn: async (url, init) => {
          try {
            abort.signal.throwIfAborted()
            const body = preflight(p, url, init, limit)
            const projected = reservation(p, body, limit)
            check(calls.length < maxCalls && reserved + projected <= ceiling, 'Local request or cost limit')
            reserved += projected
            const item = scope.getStore()
            check(item?.model === p.model && !calls.includes(item), 'Unscheduled inference')
            const index = calls.length
            item.reservedUsd = projected
            calls.push(item)
            const signal = AbortSignal.any([init.signal, abort.signal])
            return await verifiedResponse(p, item, index, () => transport(p, body, signal), signal)
          } catch(e) { throw stopped(e) }
        },
      }
    })
  }
  os.kernel.intercept('tools:pre-execute', async (req, next) => {
    if (!acceptTool(req, main) || report.delegated >= maxDelegations || abort.signal.aborted) {
      report.blocked++
      return {allow:false,reason:'Only bounded foreground delegation to Flash is enabled.'}
    }
    report.delegated++
    return next({...req,args:{task:req.args.task,thinks:'usual',maxSteps:1,background:false}})
  })
  os.kernel.intercept('llm:stream', async (req,next) => {
    try {
      const p = guardRole(req,main,solo)
      const tools = p === lead && report.delegated < maxDelegations
        ? (req.tools ?? []).filter(t => t.name === delegation).map(t => ({
          ...t, description:'Delegate a self-contained task to DeepSeek Flash. Pass only needed material. Returns its result now.',
          inputSchema:{type:'object',properties:{task:{type:'string'}},required:['task']},
        })) : []
      const mustDelegate = comparison === 'pair' && p === lead && report.delegated === 0
      const role = mustDelegate
        ? 'Delegate the supplied task exactly once via subagent_delegate. Include the relevant facts and output requirements. Return only that tool call now.'
        : comparison && (solo || p === lead)
          ? 'Work only from the supplied facts. Independently check the answer. No tools or actions are available. Return only the requested plain JSON object.'
          : p === lead ?
        'You coordinate Orchestrator (Nyx Special Edition). Delegate substantive execution to Flash via subagent_delegate. You may answer simple questions directly. Independently verify returned evidence. Respect the latest constraints. Never claim an external action or file was completed. No other tools are enabled.' :
        'You execute one delegated task for Nyx. Work only from the supplied facts. Return the result with concise checkable evidence. No tools or actions are available.'
      const item = {model:p.model, effort:p.effort, maxOutputTokens:limit}
      const events = await scope.run(item, () => next({...req,tools,reasoningEffort:'max',maxRetries:0,
        systemPrompt:(req.systemPrompt ?? '') + '\n\n' + role}))
      const source = events[Symbol.asyncIterator]()
      return (async function*() {
        try {
          let done = false
          const verified = []
          for (;;) {
            const step = await scope.run(item, () => source.next())
            if (step.done) break
            const ev = step.value
            check(!done, 'Trailing stream event')
            if (ev.type === 'usage') {
              check(calls.includes(item) && ev.usage.inputTokens + ev.usage.cacheReadTokens > 0, 'Missing provider usage')
              const counts = item.counts
              check(!item.usage && counts && counts.cacheWriteTokens === 0 && counts.outputTokens <= limit &&
                Object.entries(counts).every(([key,value]) => (ev.usage[key] ?? 0) === value), 'Mismatched usage')
              delete item.counts
              item.usage = { inputTokens: counts.inputTokens, outputTokens: counts.outputTokens, cacheReadTokens: counts.cacheReadTokens }
              item.usdEstimate = Number(estimate(p,ev.usage).toFixed(8))
              check(['inputTokens','outputTokens','cacheReadTokens'].every(key => Number.isSafeInteger(item.usage[key]) && item.usage[key] >= 0) &&
                Number.isFinite(item.usdEstimate) && item.usdEstimate <= item.reservedUsd, 'Unknown or excess token cost')
            }
            if (ev.type === 'done') {
              check(item.usage && ev.routeUsed === route(p) && ev.stopReason === (p === lead ? 'STOP' : 'stop'),'Incomplete response')
              item.finish = ev.stopReason
              done = true
            }
            verified.push(ev)
          }
          check(done,'No completion')
          const invocations = verified.filter(ev => ev.type === 'tool-call')
          if (comparison) check(invocations.length === (mustDelegate ? 1 : 0) &&
            invocations.every(ev => ev.call.name === delegation), 'Unexpected study action')
          abort.signal.throwIfAborted()
          yield* verified
        } catch(e) { throw stopped(e) }
        finally { await source.return?.() }
      })()
    } catch(e) { throw stopped(e) }
  })
  return abort.signal
}
