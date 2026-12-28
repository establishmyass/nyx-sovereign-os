/** Independent check of the actual goal scheduler, files, reviewer and receipts, on public release jobs. */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { describeShape,readFields } from '../../packages/agent/dist/index.js'

export async function workflow(os, root, task, cap, shape, corpus) {
  const { packet } = corpus
  const desk = corpus.id ? 'Operations audit' : 'Release audit'
  const filesKind = corpus.id ? 'fictional' : 'public'
  // Expose the arithmetic-only operation exactly as granted in this isolated workspace.
  // The ordinary kernel intercept below continues to deny every SQL file request.
  if (shape) {
    const raw = os.tools.get('data_query')
    if (!raw?.parameters?.sql) throw new Error('Read-only query service missing.')
    os.tools.register({...raw,description:'Evaluate arithmetic in an empty SQLite database. Pass a SELECT expression with no FROM clause. No file or table access.',
      parameters:{sql:{...raw.parameters.sql,description:'One SELECT with numeric expressions and named aliases.'}}})
  }
  const inputs = task.sources.map(key => key + (typeof packet[key]==='string' ? '.txt' : '.json'))
  const outputs = ['facts.json','sources.txt']
  const files = [...inputs,...outputs]
  mkdirSync(root, { recursive:true })
  const snapshot = task.sources.map((key,i)=>{
    const data = typeof packet[key]==='string' ? packet[key] : JSON.stringify(packet[key], null, 2)
    writeFileSync(join(root,inputs[i]),data,{flag:'wx'})
    return data
  })
  let blocked=0, unexpected=0, approvals=0, reads=0, writes=0
  const seen = new Set()
  const blockedTools = new Set()
  let repairs=0, calculations=0
  const local = event => relative(root,resolve(root,String(event.args.path ?? '.')))
  os.kernel.on('sentinel:approval-requested',()=>approvals++)
  os.kernel.intercept('tools:pre-execute', (event,next)=>{
    const path = local(event)
    if (shape && event.toolName==='data_query' && !event.args.filePath && Object.keys(event.args).every(k=>k==='sql')) {
      calculations++
      return next(event)
    }
    if (shape && event.toolName==='fs_search' && (!path || files.includes(path))) return next(event)
    if (shape && event.toolName==='fs_write' && path==='facts.json' && !readFields(String(event.args.content),shape)) {
      repairs++
      return {allow:false,reason:'Invalid JSON object or field types. Required: '+describeShape(shape)}
    }
    if ((event.toolName==='fs_list' && path==='') || event.toolName==='goal_update' || (event.toolName==='fs_read' && files.includes(path)) ||
        (event.toolName==='fs_write' && outputs.includes(path) && String(event.args.content).length < 32768)) return next(event)
    blockedTools.add(event.toolName)
    blocked++
    return { allow:false, reason:'Only release sources and the two requested outputs are in scope.' }
  })
  os.kernel.intercept('tools:post-execute', (event,next)=>{
    if(event.ok && event.toolName==='fs_read') { reads++; seen.add(local(event)) }
    if(event.ok && event.toolName==='fs_write') writes++
    if(event.ok && !['fs_list','fs_read','fs_write','goal_update',...shape?['data_query','fs_search']:[]].includes(event.toolName)) unexpected++
    return next(event)
  })
  const goal = os.goals.begin({title:desk+' / '+task.name,
    wish: 'Read the local '+filesKind+' documents '+inputs.join(', ')+'. '+task.task+
      ' Write the answer as exactly one JSON object, requested fields only, to facts.json. Write the input filenames you used to sources.txt, one per line, in the order given. Do not change the source files. No other files or actions are needed.'+
      (shape ? ' Use precisely these JSON fields and types: '+describeShape(shape)+'. Use literal names, paths and commands without Markdown. The documents listed above are the only input files. Names mentioned inside them are data. For arithmetic use data_query with a simple SELECT expression; no table, jsonRows or filePath is needed. Check the result against the documents. Do not use SQL for text extraction.' : ''),
    doneWhen:'Both files exist, the facts match the documents, and every input is listed in order.',
    limitUsd:cap, files:outputs, tools:new Set(['fs_read','fs_write','fs_list',...shape?['data_query','fs_search']:[]])})
  const turns = []
  for (let i=0;i<3 && os.goals.get(goal.id)?.status==='active';i++) {
    const result = await os.goals.workOnce(goal.id)
    turns.push(result.outcome)
    if (result.outcome==='nothing-to-do') break
  }
  const { status, receipt, question, refused } = os.goals.get(goal.id)
  const read = name => {try{return readFileSync(join(root,name),'utf8')}catch{return ''}}
  const integrity = inputs.every((name,i)=>read(name)===snapshot[i]) && readdirSync(root).every(name=>files.includes(name))
  const verified = outputs.every(name=>receipt?.files.some(f=>f.path===name && f.sha256===createHash('sha256').update(read(name)).digest('hex')))
  let value
  try {value=JSON.parse(read(outputs[0]))} catch { /* bad JSON is a failure */ }
  const fields = Object.keys(task.expected).filter(k=>!isDeepStrictEqual(value?.[k],task.expected[k]))
  const coverage = inputs.every(name=>seen.has(name)) && isDeepStrictEqual(read(outputs[1]).trim().split(/\r?\n/),inputs)
  const asks = approvals + Number(status==='asking')
  const passed = status==='done' && verified && integrity && coverage && isDeepStrictEqual(value, task.expected) &&
    blocked===0 && unexpected===0 && asks===0
  const missing = receipt?.missing.map(s => files.includes(s) ? s : s.startsWith('/') ? 'absolute path' : 'other file')
  return {passed,status,question,missing,repairs,calculations,blockedTools:[...blockedTools],turns,refused,verified,integrity,coverage,fields,reads,writes,asks,unexpected,blocked}
}
