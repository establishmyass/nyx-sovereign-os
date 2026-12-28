import {mkdtemp, mkdir, rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {tmpdir} from 'node:os'
import {lead,worker,route,delegation,check,Stop,installRoutes} from './routes.mjs'

export const demoTask = '请务必把这项计算交给执行助手做一次，拿到结果后独立复核。虚构午餐报价，原定 80 人，现改为 85 人，其中素食 20 人。每人 19 美元，饮料另计，不加税。只返回一行，按“普通餐 XX 份，素食 XX 份，小计 XXXX 美元，饮料另计”填写数字，不要发送邮件。'
export function demoPass(report) {
  const text = report.answer?.replace(/[\s,，]/g,'') ?? ''
  return report.delegated === 1 && report.verifiedHandoffs === 1 && !report.blocked &&
    report.calls.map(x=>x.model).join() === [lead.model,worker.model,lead.model].join() &&
    /普通餐65份素食20份小计1615美元饮料另计/.test(text)
}

// No session, config, or credential is taken from a regular Nyx home.
export async function run(task, transport, demo=false, comparison) {
  check(comparison === undefined || (!demo && ['solo', 'pair'].includes(comparison)), 'Unknown experiment')
  const solo = comparison === 'solo'
  check(task.trim().length > 0 && task.length <= 12000,'Provide 1 to 12000 characters')
  const root = resolve(import.meta.dirname, '../../..')
  const {createNyxOs,NYX_OS_VERSION} = await import(pathToFileURL(join(root,'packages/cli/dist/index.js')))
  const report = {nyxVersion:NYX_OS_VERSION, calls:[], delegated:0, verifiedHandoffs:0, blocked:0}
  const folder = await mkdtemp(join(tmpdir(),'nyx-se-'))
  let os
  try {
    const workspaceRoot = join(folder,'work')
    await mkdir(workspaceRoot,{mode:0o700})
    os = await createNyxOs({homeDir:join(folder,'home'),workspaceRoot,
      env:{GEMINI_API_KEY:'local-neon-binding',DEEPSEEK_API_KEY:'local-flash-binding'},
      port:0,enableTelegramPolling:false,enableDiscordGateway:false,enableFeishuWs:false,enableQq:false,
      modelsEveryMs:0,watchdogIntervalMs:0,schedulerIntervalMs:0,goalsEveryMs:0,backupIntervalMs:0})
    const sessionId = 'nyx-se'
    const limits = demo ? { limit: 2048, maxCalls: 3, maxDelegations: 1 }
      : comparison ? { comparison, limit: 3072, maxCalls: solo ? 1 : 3, maxDelegations: solo ? 0 : 1 }
        : { limit: 4096, maxCalls: 5, maxDelegations: 2 }
    const primary = route(solo ? worker : lead)
    const signal = installRoutes(os,sessionId,transport,report,limits)
    const result = await os.agent.chat({message:task,sessionId,role:'coordinator',
      routeOverride:primary,reasoningEffort:'max',
      // A last-step prose reminder would bias the paired JSON task. The transport
      // still permits exactly three requests, and the final call has no tools.
      maxSteps:comparison==='pair' ? 3 : limits.maxDelegations+1,
      allowedTools:new Set(solo ? [] : [delegation]),exactTools:true,signal:AbortSignal.any([signal,AbortSignal.timeout(150000)]),
      onEvent(event) {
        if(event.type==='tool-end' && event.call.name===delegation && event.ok &&
          event.output.includes(route(worker))) report.verifiedHandoffs++
      }})
    signal.throwIfAborted()
    check(result.routeUsed===primary && !result.saidNothing && result.text.trim(),'Missing final answer')
    check(report.verifiedHandoffs === report.delegated && report.blocked===0,'Unverified delegation')
    const balance = os.router.dailySummary()
    report.settledCalls = balance.totalCalls
    report.heldUsd = balance.heldUsd
    check(balance.totalCalls === report.calls.length && balance.heldUsd === 0, 'Unsettled inference')
    report.answer=result.text
    report.estimatedUsd=Number(report.calls.reduce((n,r)=>n+r.usdEstimate,0).toFixed(8))
    if(demo) check(demoPass(report),'Demo did not satisfy the independent check')
    return report
  } catch(e) {
    const message = e instanceof Stop ? e.message : 'Run stopped ('+e.name+')'
    return {...report, error:message}
  } finally {
    try { await os?.shutdown() } finally { await rm(folder,{recursive:true,force:true}) }
  }
}

export function remote() {
  const credentials = new Map([lead,worker].map(p=>[p,process.env[p.key]]))
  for (const [p,key] of credentials) {
    check(key,'Missing '+p.key)
    delete process.env[p.key]
  }
  return (p,body,signal) => {
    check(credentials.has(p),'Not an approved provider')
    const auth=p===lead?{'x-goog-api-key':credentials.get(p)}:{authorization:'Bearer '+credentials.get(p)}
    return fetch(p.url,{method:'POST',redirect:'error',signal,headers:{'content-type':'application/json',...auth},body})
  }
}

if (import.meta.main) {
  const mode=process.argv[2] === '--research' ? process.argv[3] : undefined
  if (!['--demo','--ask'].includes(mode)) {
    console.log('Orchestrator (Nyx Special Edition)\n--research --demo  Paid live check with fictional data\n--research --ask   Paid trial. Read one task from stdin. It can be sent to Google and DeepSeek.')
  } else {
    try {
      let task=mode==='--demo'?demoTask:''
      if(mode==='--ask') {
        process.stdin.setEncoding('utf8')
        for await(const part of process.stdin) {task+=part;check(task.length<=12000,'Task too long')}
      }
      const report=await run(task,remote(),mode==='--demo')
      console.log(JSON.stringify(report,null,2))
      if(report.error)process.exitCode=1
    } catch(e) {
      console.error(e instanceof Stop?e.message:'Check Node version and the Nyx build.')
      process.exitCode=1
    }
  }
}
