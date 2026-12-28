import nodeTest from 'node:test'
import assert from 'node:assert/strict'
import {demoTask, demoPass, run} from './orchestrator.mjs'
import {lead,worker,preflight,acceptTool,guardRole,route,delegation} from './routes.mjs'

// A process-wide replacement would also disable unrelated loopback fixtures in shared test runs.
const test = (title, runCase) => nodeTest(title, t => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Test tried to use the network') })
  return runCase()
})
function sse(value) {
  return new Response('data: '+JSON.stringify(value)+'\n\n'+(value.model?'data: [DONE]\n\n':''),{headers:{'content-type':'text/event-stream'}})
}
const correct='普通餐 65 份，素食 20 份，小计 1615 美元，饮料另计'
function gemini(part) {
  return sse({modelVersion:lead.model, candidates:[{content:{role:'model',parts:[part]},finishReason:'STOP'}],
    usageMetadata:{promptTokenCount:20,candidatesTokenCount:10,thoughtsTokenCount:5}})
}
const delegated={functionCall:{name:delegation,args:{task:'Test handoff: 85 people, 20 vegetarian, $19 each.'}},thoughtSignature:'test-signature'}
test('Real Nyx -> Neon -> subagent -> Flash -> Neon with mock SSE',async()=>{
  const seen=[]
  const result=await run(demoTask, async(p,raw)=>{
    const body=JSON.parse(raw)
    seen.push({p,body})
    if(seen.length===1)return gemini(delegated)
    if(p===worker)return sse({model:worker.model,choices:[{delta:{content:'CHECKSUM-1615'},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:9}})
    return gemini({text:correct})
  },true)
  assert.equal(result.error,undefined,JSON.stringify(result))
  assert.equal(demoPass(result),true)
  assert.equal(demoPass({...result,answer:correct.replace('1615','1520')}),false)
  assert.deepEqual(seen.map(x=>x.p),[lead,worker,lead])
  assert.deepEqual(result.calls.map(c=>c.receipt.call),[1,2,3])
  assert.deepEqual(result.calls.map(c=>c.receipt.end),['eof','done','eof'])
  assert.ok(result.calls.every(c=>c.receipt.usage==='valid' && c.receipt.model==='match' && c.reservedUsd>=c.usdEstimate))
  const [a,b,c]=seen.map(x=>x.body)
  for (const payload of [a,c]) {
    assert.equal(payload.generationConfig.thinkingConfig.thinkingLevel,'xhigh')
    assert.equal(payload.generationConfig.maxOutputTokens,2048)
  }
  assert.equal(b.model,'deepseek-flash')
  assert.equal(b.reasoning_effort,'max')
  assert.equal(b.thinking.type,'enabled')
  assert.equal(b.max_tokens,2048)
  assert.equal(b.tools,undefined)
  assert.match(JSON.stringify(c.contents),/CHECKSUM-1615/)
  assert.doesNotMatch(JSON.stringify(b),/test-signature/)
  assert.equal(result.calls[0].usage.outputTokens,15)
})
test('Execution stops on unauthorized model, effort, fallback or destination',()=>{
  const data={model:worker.model,reasoning_effort:'max'}
  for(const bad of [{model:'deepseek-v4-pro'},{reasoning_effort:'high'}]){
    assert.throws(()=>preflight(worker,worker.url,{method:'POST',body:JSON.stringify({...data,...bad})},512))
  }
  assert.throws(()=>preflight(lead,lead.url.replace('neon','carbon'),{method:'POST'},512))
  const r={sessionId:'main',route:route(lead),purpose:'interactive'}
  assert.throws(()=>guardRole({...r,fallbackRoute:route(worker)},'main'))
  assert.throws(()=>guardRole({...r,sessionId:'main:sub:a'},'main'))
  assert.throws(()=>guardRole({...r,sessionId:'main:sub:a:sub:b',route:route(worker)},'main'))
})
test('Refuses background, nested delegation and non-delegation actions',()=>{
  const r={toolName:delegation,args:{task:'calculate'},ctx:{sessionId:'se'}}
  assert.ok(acceptTool(r,'se'))
  assert.ok(!acceptTool({...r,args:{task:'calculate',background:true}},'se'))
  assert.ok(!acceptTool({...r,toolName:'shell'},'se'))
  assert.ok(!acceptTool({...r,ctx:{sessionId:'se:sub:1'}},'se'))
})
test('HTTP error stops without retry or fallback',async()=>{
  let attempts=0
  const report=await run('test', async()=>{ attempts++;return new Response('no',{status:429}) })
  assert.equal(attempts,1)
  assert.ok(report.error)
})
test('Simple message can finish without Flash',async()=>{
  const report=await run('test',async()=>gemini({text:'Hi'}))
  assert.equal(report.answer,'Hi')
  assert.equal(report.calls.length,1)
  assert.equal(report.delegated,0)
})
test('Wrong returned model fails closed before further calls',async()=>{
  let attempts=0
  const report=await run('test', async()=>{
    attempts++
    return sse({modelVersion:'gemini-4-carbon',candidates:[{content:{role:'model',parts:[{text:'Hi'}]},finishReason:'STOP'}],
      usageMetadata:{promptTokenCount:20,candidatesTokenCount:10}})
  })
  assert.equal(attempts,1)
  assert.ok(report.error)
  assert.equal(report.answer,undefined)
})

async function mockKernel(transport, maxCalls=2) {
  const {installRoutes}=await import('./routes.mjs')
  const hooks=new Map(), endpoints=new Map()
  const os={router:{setLearns(){}, setDailyBudget(){}, listRoleRoutes:()=>[]},
    llm:{setDynamicEndpointResolver:(k,v)=>endpoints.set(k,v)},
    kernel:{intercept:(k,v)=>hooks.set(k,v)}}
  const report={calls:[],delegated:0,verifiedHandoffs:0,blocked:0}
  const signal=installRoutes(os,'main',transport,report,{limit:1024,maxCalls,maxDelegations:2})
  async function call(id,size,tokens) {
    const req={purpose:'interactive',route:route(worker),sessionId:'main:sub:'+id}
    const events=await hooks.get('llm:stream')(req,async function*(){
      const endpoint=endpoints.get(worker.provider)(worker.model)
      const body=JSON.stringify({model:worker.model,reasoning_effort:'max',text:'a'.repeat(size)})
      const response=await endpoint.fetchFn(worker.url,{method:'POST',body,signal})
      await response.text()
      yield {type:'usage',usage:{inputTokens:20,cacheReadTokens:0,outputTokens:tokens}}
      yield {type:'done',routeUsed:route(worker),stopReason:'stop'}
    })
    for await (const event of events) void event
  }
  return {call,report}
}
test('Request and cost limits apply before transport',async()=>{
  let attempts=0
  const transport=async()=>{ attempts++;return sse({model:worker.model}) }
  const noCalls=await mockKernel(transport,0)
  await assert.rejects(noCalls.call('a',1,2),/Local request or cost limit/)
  const expensive=await mockKernel(transport)
  await assert.rejects(expensive.call('b',1800000,2),/Local request or cost limit/)
  assert.equal(attempts,0)
})
test('Concurrent worker calls keep their own usage when returned out of order',async()=>{
  const gate=Promise.withResolvers()
  let first=true
  const {call,report}=await mockKernel(async(_p, raw)=>{
    if(first) {first=false;await gate.promise}
    return sse({model:worker.model,choices:[{finish_reason:'stop'}],usage:{prompt_tokens:20,completion_tokens:JSON.parse(raw).text.length===1 ? 13 : 7}})
  })
  const slow=call('a',1,13)
  const fast=call('b',3,7)
  try { await fast } finally { gate.resolve() }
  await slow
  assert.deepEqual(report.calls.map(c=>c.usage.outputTokens),[13,7])
})

const event=value=>'data: '+JSON.stringify(value)+'\n\n'
const stream=body=>new Response(body,{headers:{'content-type':'text/event-stream'}})
const opening=event({modelVersion:lead.model,candidates:[{content:{role:'model',parts:[delegated]}}]})
const completion=event({modelVersion:lead.model,candidates:[{finishReason:'STOP'}],
  usageMetadata:{promptTokenCount:20,candidatesTokenCount:10,thoughtsTokenCount:5,cachedContentTokenCount:3}})
const answer=event({model:worker.model,choices:[{delta:{content:'INTERMEDIATE-VALUE'},finish_reason:null}],usage:null})
const end=event({model:worker.model,choices:[{delta:{},finish_reason:'stop'}]})
const cost=event({model:worker.model,choices:[],usage:{prompt_tokens:10,completion_tokens:9,prompt_cache_hit_tokens:3}})
const done='data: [DONE]\n\n'
test('A complete separated usage trailer is reconciled per call before exposing the result',async()=>{
  const replies=[stream(opening+completion),stream(answer+end+cost+done),gemini({text:correct})]
  const result=await run(demoTask,async()=>replies.shift(),true)
  assert.equal(result.error,undefined)
  assert.deepEqual(result.calls[0].usage,{inputTokens:17,cacheReadTokens:3,outputTokens:15})
  assert.deepEqual(result.calls[1].usage,{inputTokens:7,cacheReadTokens:3,outputTokens:9})
  assert.deepEqual(result.calls.map(c=>c.receipt.frames),[2,3,1])
  assert.equal(result.settledCalls,3)
  assert.equal(result.heldUsd,0)
  assert.doesNotMatch(JSON.stringify(result),/INTERMEDIATE-VALUE|test-signature/)
})
test('A streamed handoff with missing, malformed or truncated evidence cannot reach Flash', async()=>{
  for (const body of [opening,opening+completion.replace('STOP','MAX_TOKENS'),opening+completion.replace('STOP','SAFETY'),
    opening+completion.replace('"thoughtsTokenCount":5','"thoughtsTokenCount":-1'),
    opening+'data: broken\n\n'+completion,opening+done+completion,opening+completion+event({modelVersion:'wrong'})]) {
    let sent=0
    const result=await run(demoTask,async()=>{sent++;return stream(body)},true)
    assert.ok(result.error)
    assert.equal(result.answer,undefined)
    assert.equal(result.delegated,0)
    assert.equal(sent,1)
  }
})
test('A partial or unpriced worker result is never sent back to Neon',async()=>{
  const write=event({model:worker.model,choices:[],usage:{prompt_tokens:10,completion_tokens:9,prompt_tokens_details:{cache_write_tokens:1}}})
  for (const body of [answer+end+cost,answer+cost+done,answer+end+done+cost,answer+end+write+done,
    answer+end+cost.replace('"completion_tokens":9','"completion_tokens":9000')+done]) {
    const seen=[]
    const result=await run(demoTask,async(p,raw)=>{
      seen.push(p)
      assert.doesNotMatch(raw,/INTERMEDIATE-VALUE/)
      return seen.length===1?gemini(delegated):stream(body)
    },true)
    assert.deepEqual(seen,[lead,worker])
    assert.ok(result.error)
    assert.equal(result.answer,undefined)
    assert.equal(result.verifiedHandoffs,0)
  }
})
test('An altered driver usage event cannot become a verified completion',async()=>{
  const {call}=await mockKernel(async()=>stream(answer+end+cost+done))
  await assert.rejects(call('a',1,9),/Mismatched usage/)
})

test('paired prompts have no last-step prose override or extra worker actions',async()=>{
  const seen=[]
  const report=await run('Read two public sources',async(p,raw)=>{
    seen.push(p)
    assert.doesNotMatch(raw,/Answer the owner in words now/)
    if(seen.length===1){
      assert.match(raw,/exactly once via subagent_delegate/)
      return gemini(delegated)
    }
    assert.equal(JSON.parse(raw).tools?.length ?? 0,0)
    if(p===worker)return stream(answer+end+cost+done)
    assert.match(raw,/Return only the requested plain JSON object/)
    return gemini({text:'{}'})
  },false,'pair')
  assert.equal(report.error,undefined)
  assert.deepEqual(seen,[lead,worker,lead])
  assert.equal(report.verifiedHandoffs,1)
  assert.equal(report.settledCalls,3)
  assert.equal(report.heldUsd,0)
})
test('direct Neon answer, extra delegations and mismatched stop codes cannot start a paired trial',async()=>{
  for (const response of [
    gemini({text:'{}'}),
    sse({modelVersion:lead.model,candidates:[{content:{role:'model',parts:[delegated,delegated]},finishReason:'STOP'}],
      usageMetadata:{promptTokenCount:20,candidatesTokenCount:10}}),
    stream(opening+completion.replace('STOP','stop')),
  ]) {
    const seen=[]
    const report=await run('test',async p=>{seen.push(p);return response},false,'pair')
    assert.ok(report.error)
    assert.deepEqual(seen,[lead])
    assert.equal(report.answer,undefined)
    assert.equal(report.delegated,0)
  }
})
test('single-model comparison strips all tools and enforces the same JSON output',async()=>{
  const seen=[]
  const report=await run('Read two public sources',async(p,raw)=>{
    seen.push(p)
    assert.doesNotMatch(raw,/Answer the owner in words now/)
    assert.match(raw,/Return only the requested plain JSON object/)
    assert.equal(JSON.parse(raw).tools?.length ?? 0,0)
    return stream(answer+end+cost+done)
  },false,'solo')
  assert.equal(report.error,undefined)
  assert.deepEqual(seen,[worker])
  assert.equal(report.delegated,0)
  assert.equal(report.settledCalls,1)
})
