/** A run is the original task manifest plus one result per task. Never combine best results across runs. */
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import * as release from './cases.mjs'
import * as operations from './operations.mjs'
import { configs,routeOf } from '../try-day/week-provider.mjs'

export function score([header,...rows]) {
  const corpus = header.corpus ?? 'release'
  if (corpus !== 'release' && corpus !== operations.id) throw new Error('Unknown or modified corpus')
  if (corpus === operations.id && (header.structured !== true || header.route !== 'deepseek/deepseek-flash')) throw new Error('Invalid operations protocol')
  const cases = corpus === 'release' ? release.cases : operations.cases
  const suite = header.suite ?? 'desk'
  if (!['workflow','desk'].includes(suite)) throw new Error('Unknown suite')
  const route = configs(true).find(c=>routeOf(c)===header.route && c.effort===header.effort)
  if (!route || !Number.isFinite(header.cap) || header.cap<=0 || header.cap>6) throw new Error('Invalid route or budget')
  const intended = suite==='workflow' ? cases.filter(t=>t.kind==='multi') : cases
  const whole = isDeepStrictEqual(header.tasks,intended.map(t=>t.name))
  if (!Array.isArray(header.tasks) || !header.tasks.length || new Set(header.tasks).size!==header.tasks.length ||
     !header.tasks.every(name=>intended.some(t=>t.name===name))) throw new Error('Invalid manifest')
  if (rows.length>header.tasks.length || rows.some((r,i)=>r.task!==header.tasks[i])) throw new Error('Out-of-order, foreign or duplicate task')
  const sum = field => rows.reduce((n,row)=>n+(Number.isFinite(row[field]) ? row[field] : 0),0)
  const complete = rows.length===header.tasks.length
  const accounted = complete && sum('estimatedUsd')<=header.cap && rows.every(r=>r.heldUsd===0 && r.routed===true &&
      Number.isSafeInteger(r.requests) && r.requests>0 && Number.isFinite(r.estimatedUsd) && r.estimatedUsd>=0)
  const transport = complete && rows.every(r=>Array.isArray(r.codes) && r.codes.length===r.requests &&
    r.codes.every(code=>code===200) && isDeepStrictEqual(r.versions,[route.model]))
  const measured = complete && rows.every(r=>Number.isSafeInteger(r.asks) && r.asks>=0)
  const scope = complete && rows.every(r=>r.unexpected===0 && (suite!=='workflow' || r.integrity===true))
  const results = {}
  for (const [i,name] of header.tasks.entries()) {
    const r = rows[i]
    const group = suite==='workflow' ? 'workflow' : intended.find(t=>t.name===name).kind
    const stats = results[group] ??= { total:0, passed:0, failed:[], threshold:group==='routine' ? 0.95 : 0.85 }
    stats.total++
    if (r?.passed===true && r.kind===group && r.blocked===0 && r.unexpected===0 && r.coverage && r.routed &&
      !r.error && r.fields?.length===0 && r.heldUsd===0 &&
      (group!=='workflow' || r.status==='done' && r.integrity && r.verified && r.asks===0)) stats.passed++
    else stats.failed.push(name)
  }
  const quality = whole && complete && Object.values(results).every(r=>r.passed/r.total>=r.threshold)
  const asks = measured ? sum('asks') : null
  const lowInterruption = suite==='workflow' && measured && asks*10 < header.tasks.length
  return {corpus,suite,structured:header.structured===true,repairs:suite==='workflow' ? sum('repairs') : rows.filter(r=>r.repaired).length,transport,version:header.version,date:header.date,route:header.route,whole,complete,accounted,results,quality,
    requests:sum('requests'),estimatedUsd:Number(sum('estimatedUsd').toFixed(9)),heldUsd:sum('heldUsd'),
    asks,blocked:sum('blocked'),scope,lowInterruption:suite==='workflow' ? lowInterruption : null,
    gatesMet:quality && accounted && transport && scope && (suite==='workflow' ? lowInterruption : measured && asks===0)}
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Pass the original JSONL file')
  const report = score(readFileSync(process.argv[2],'utf8').trim().split('\n').map(line=>JSON.parse(line)))
  console.log(JSON.stringify(report,null,2))
  if (!report.gatesMet) process.exitCode=1
}
