/** Evidence for model trials only. No input, output, identifiers from the wire, headers or error text. */
export const transportProtocol = 'model-stream-v1'
const maxLine = 1024 * 1024
const count = n => Number.isSafeInteger(n) && n >= 0

export function beginCall(call) {
  return {call, status:0, mime:'none', model:'missing', frames:0, malformed:0, finish:false,
    usage:'missing', end:'pending', providerError:false}
}

export function verifiedCall(config, call, index) {
  return call?.call===index+1 && Object.keys(call).length===Object.keys(beginCall(1)).length &&
    call.status===200 && call.mime==='sse' && call.model==='match' && count(call.frames) && call.frames>0 &&
    call.malformed===0 && call.finish===true && call.usage==='valid' && call.providerError===false &&
    (call.end==='done' || (config.protocol==='gemini' && call.end==='eof'))
}

export function verifiedCalls(config, calls, requests) {
  return Array.isArray(calls) && calls.length===requests && requests>0 && requests<=40 &&
    Array.from(calls).every((call,i)=>verifiedCall(config,call,i))
}

function validUsage(gemini, data) {
  const input = gemini ? data.promptTokenCount : data.prompt_tokens
  if (!count(input) || input===0) return false
  const output = gemini ? data.candidatesTokenCount ?? data.thoughtsTokenCount : data.completion_tokens
  if (!count(output) || (gemini && data.thoughtsTokenCount!==undefined && !count(data.thoughtsTokenCount))) return false
  const reads = gemini ? [data.cachedContentTokenCount] : [data.prompt_tokens_details?.cached_tokens, data.prompt_cache_hit_tokens]
  const writes = gemini ? 0 : data.prompt_tokens_details?.cache_write_tokens ?? 0
  return count(writes) && writes<=input && reads.every(n=>n===undefined || (count(n) && n+writes<=input))
}

function observer(config, record, onUsage) {
  const gemini = config.protocol==='gemini'
  const decoder = new TextDecoder()
  let tail = ''
  let skipping = false
  function accept(line) {
    line = line.trim()
    if (!line.startsWith('data:')) return
    const payload = line.slice(5).trim()
    if (!payload) return
    if (payload==='[DONE]') { record.end='done'; return }
    let event
    try { event=JSON.parse(payload) } catch { record.malformed++; return }
    if (!event || typeof event!=='object' || Array.isArray(event)) { record.malformed++; return }
    record.frames++
    if (event.error!=null) record.providerError=true
    const model = gemini ? event.modelVersion : event.model
    if (model!==undefined && record.model!=='mismatch') record.model=model===config.model ? 'match' : 'mismatch'
    const reason = gemini ? event.candidates?.[0]?.finishReason ?? event.promptFeedback?.blockReason : event.choices?.[0]?.finish_reason
    if (typeof reason==='string' && reason.length) record.finish=true
    const usage = gemini ? event.usageMetadata : event.usage
    if (usage!=null && record.usage!=='invalid') {
      record.usage=validUsage(gemini,usage) ? 'valid' : 'invalid'
      // Optional reconciliation for the bounded two-model experiment. Only numbers
      // cross this boundary. Never pass a provider event or a free-form usage object.
      if (onUsage && record.usage==='valid') {
        const prompt = gemini ? usage.promptTokenCount : usage.prompt_tokens
        const cached = gemini ? usage.cachedContentTokenCount ?? 0 :
          usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0
        const written = gemini ? 0 : usage.prompt_tokens_details?.cache_write_tokens ?? 0
        const output = gemini ? (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0) : usage.completion_tokens
        onUsage({inputTokens:prompt-cached-written,cacheReadTokens:cached,cacheWriteTokens:written,outputTokens:output})
      }
    }
  }
  return (chunk, eof) => {
    const lines = decoder.decode(chunk,{stream:!eof}).split('\n')
    for (const [i,part] of lines.entries()) {
      if (record.end!=='pending') break
      const complete = eof || i!==lines.length-1
      if (!skipping && tail.length+part.length>maxLine) { record.malformed++; skipping=true; tail='' }
      if (!skipping) tail+=part
      if (complete) {
        if (!skipping) accept(tail)
        tail=''
        skipping=false
      }
    }
    if (eof && record.end==='pending') record.end='eof'
  }
}

// Pull only on demand. An upstream reset, local cancellation and a clean EOF have
// different meanings. Never let data following the driver's first [DONE] repair a receipt.
export async function observeResponse(config, record, send, signal, onUsage) {
  let response
  try { response=await send() } catch (error) {
    record.end=signal?.aborted ? 'aborted' : 'fetch-error'
    throw error
  }
  record.status=response.status
  const type=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  record.mime=type==='text/event-stream' ? 'sse' : type==='application/json' ? 'json' : type ? 'other' : 'none'
  if (!response.ok || record.mime!=='sse' || !response.body) {
    record.end=response.ok ? 'non-sse' : 'http-error'
    void response.body?.cancel().catch(()=>{})
    const json=record.mime==='json'
    return new Response([204,205,304].includes(response.status) ? null : json ? '{"error":true}' : 'Trial request failed.', {
      status:response.status, headers:{'content-type':json ? 'application/json' : 'text/plain'},
    })
  }
  const reader=response.body.getReader()
  const observe=observer(config,record,onUsage)
  return new Response(new ReadableStream({
    async pull(controller) {
      let next
      try { next=await reader.read() } catch (error) {
        if (record.end==='pending') record.end=signal?.aborted ? 'aborted' : 'read-error'
        controller.error(error)
        return
      }
      if (record.end!=='pending') return
      observe(next.value,next.done)
      if (!next.done) controller.enqueue(next.value)
      if (next.done || record.end==='done') {
        controller.close()
        if (!next.done) void reader.cancel().catch(()=>{})
      }
    },
    cancel() {
      if (record.end==='pending') record.end=signal?.aborted ? 'aborted' : 'cancelled'
      return reader.cancel().catch(()=>{})
    },
  },{highWaterMark:0}),{status:response.status,headers:{'content-type':'text/event-stream'}})
}
