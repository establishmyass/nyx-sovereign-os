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
  return new Response('data: '+JSON.stringify(value)+'\n\n',{headers:{'content-type':'text/event-stream'}})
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
  const {call,report}=await mockKernel(async()=>{
    if(first) {first=false;await gate.promise}
    return sse({model:worker.model})
  })
  const slow=call('a',1,13)
  const fast=call('b',3,7)
  try { await fast } finally { gate.resolve() }
  await slow
  assert.deepEqual(report.calls.map(c=>c.usage.outputTokens),[13,7])
})
