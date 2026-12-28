import assert from 'node:assert/strict'
import { test } from 'node:test'
import { beginCall, observeResponse, verifiedCalls } from '../try-day/trial-transport.mjs'
import { configs, providerFor } from '../try-day/week-provider.mjs'

const [flash,neon]=configs(true)
const enc=new TextEncoder()
const headers={'content-type':'Text/Event-Stream; charset=utf-8','x-trial':'secret-header'}
const data=frame=>' \tdata: '+JSON.stringify(frame)+'\r\n\r\n'
const valid={model:flash.model,choices:[{finish_reason:'stop',delta:{content:'隐私'}}],usage:{prompt_tokens:4,completion_tokens:2}}
const final=data(valid)+'data: [DONE]'

async function check(config, body) {
  const call=beginCall(1)
  const res=await observeResponse(config,call,async()=>new Response(body,{headers}))
  assert.equal(res.headers.has('x-trial'),false)
  await res.text()
  assert.doesNotMatch(JSON.stringify(call),/secret|隐私/)
  return call
}
test('split UTF-8, CRLF, BOM, usage:null and an unterminated tail are observed without saving text',async()=>{
  const bytes=enc.encode('\uFEFF: ping\r\n'+data({model:flash.model,usage:null})+final)
  const body=new ReadableStream({start(controller){
    for(const byte of bytes) controller.enqueue(Uint8Array.of(byte))
    controller.close()
  }})
  const call=await check(flash,body)
  assert.equal(verifiedCalls(flash,[call],1),true)
  assert.equal(call.frames,2)
  const gem=await check(neon,data({modelVersion:neon.model,candidates:[{finishReason:'STOP'}],
    usageMetadata:{promptTokenCount:4,candidatesTokenCount:1,thoughtsTokenCount:2}}).trim())
  assert.equal(gem.end,'eof')
  assert.equal(verifiedCalls(neon,[gem],1),true)
})
test('a wrong model, invalid usage, malformed frame or inline error stays disqualifying even before a valid frame',async()=>{
  for(const first of [
    data({model:'secret-response'}),data({usage:{prompt_tokens:2,completion_tokens:-1}}),
    data({usage:{prompt_tokens:2,completion_tokens:0,prompt_cache_hit_tokens:3}}),
    data({error:{message:'secret-diagnostic'}}),'data: [secret-invalid]\n',data(null),
    'data: '+ 'x'.repeat(1024*1024)+'\n',
  ]) assert.equal(verifiedCalls(flash,[await check(flash,first+final)],1),false)
  assert.equal((await check(flash,'data: [DONE]\n'+final)).frames,0)
  const missing=await check(flash,data({...valid,model:undefined})+'data: [DONE]')
  assert.equal(missing.model,'missing')
  assert.equal(verifiedCalls(flash,[missing],1),false)
})
test('an interrupted fetch, abort, HTTP error, JSON error and reader cancel are distinct and private',async()=>{
  const abort=new AbortController()
  const calls=[1,2,3,4,5].map(beginCall)
  const fail=async()=>{throw new Error('secret-network')}
  await assert.rejects(observeResponse(flash,calls[0],fail))
  abort.abort()
  await assert.rejects(observeResponse(flash,calls[1],fail,abort.signal))
  for (const [i,status] of [[2,502],[3,200]]) {
    const res=await observeResponse(flash,calls[i],async()=>new Response('secret-error',{status,headers:{'content-type':'application/json'}}))
    assert.doesNotMatch(await res.text(),/secret/)
  }
  const open=await observeResponse(flash,calls[4],async()=>new Response(final,{headers}))
  await open.body.cancel()
  assert.deepEqual(calls.map(c=>c.end),['fetch-error','aborted','http-error','non-sse','cancelled'])
  assert.doesNotMatch(JSON.stringify(calls),/secret/)
})

test('parallel attempts keep dispatch order and a retry of an uncertain request never reaches fetch',async t=>{
  const provider=await providerFor(flash,true,'secret-local')
  let resolve, attempts=0, resolver
  t.mock.method(globalThis,'fetch',async()=>{
    if (++attempts===1) return new Promise(ok=>{resolve=ok})
    throw new Error('secret-connection')
  })
  provider.mount({router:{useOnly(){}},llm:{setDynamicEndpointResolver(name,fn){if(name===flash.provider) resolver=fn}}})
  const invoke=send=>send(flash.baseUrl+flash.path,{method:'POST',body:JSON.stringify({
    model:flash.model,reasoning_effort:'max',thinking:{type:'enabled'},max_tokens:20,
  })})
  const first=invoke(resolver(flash.model).fetchFn)
  const second=resolver(flash.model).fetchFn
  await assert.rejects(invoke(second))
  await assert.rejects(async()=>invoke(second),{code:'MODEL_PRIVACY_BLOCKED',beforeTransport:false})
  resolve(new Response(final,{headers}))
  await (await first).text()
  assert.equal(attempts,2)
  assert.equal(provider.denied,1)
  assert.equal(provider.verified,false)
  assert.deepEqual(provider.statusCodes,[200,0])
  assert.deepEqual(provider.versions,[])
  assert.deepEqual(provider.calls.map(c=>c.end),['done','fetch-error'])
  assert.doesNotMatch(JSON.stringify(provider.calls),/secret/)
  await provider.close()
})
