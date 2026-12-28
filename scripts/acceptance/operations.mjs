/** Fictional operations desk, separate from release-document tuning. All amounts in cents.
 * Keep the manifest and expected values private to the scorer. Only field names and types
 * are included in requests. Never select the best response across repeated runs.
 */
import { createHash } from 'node:crypto'

export const packet = {
  orders: [
    {id:'A1',sku:'P',qty:12,unit:240,site:'North',stage:'confirmed'},
    {id:'A2',sku:'Q',qty:5,unit:810,site:'West',stage:'confirmed'},
    {id:'A3',sku:'P',qty:9,unit:240,site:'West',stage:'cancelled'},
    {id:'A4',sku:'P',qty:6,unit:250,site:'West',stage:'confirmed'},
    {id:'A5',sku:'Q',qty:4,unit:795,site:'North',stage:'pending'},
  ],
  stock: {North:{P:18,Q:1},West:{P:7,Q:3},bufferPerSku:2},
  dispatch: [{order:'A1',shipped:8,carrier:'Rail'},{order:'A2',shipped:3,carrier:'Van'},{order:'A4',shipped:6,carrier:'Van'}],
  returns: [{order:'A1',accepted:2,pending:1},{order:'A4',accepted:1,pending:0}],
  fees: {Rail:{base:30,each:8},Van:{base:45,each:12},rule:'One base fee per dispatch record, plus each times units shipped.'},
  paid: [{ref:'A1',amount:1740},{ref:'A2',amount:2000},{ref:'A2',amount:430},{ref:'A4',amount:1200}],
  invoice: {number:'I72',account:'Cloud',issued:'2026-11-28',due:'2026-12-14',total:12450,credit:310},
  bank: [{invoice:'I72',amount:5400,state:'cleared'},{invoice:'I71',amount:4400,state:'cleared'},
    {invoice:'I72',amount:1340,state:'pending'},{invoice:'I72',amount:4010,state:'cleared'}],
  rates: {Cloud:{minimum:2000,lateFlat:120},Retail:{minimum:3500,lateFlat:105},asOf:'2026-12-16'},
  roster: [{id:'Rae',site:'North',start:480,end:780},{id:'Kai',site:'West',start:720,end:970},
    {id:'Ana',site:'North',start:750,end:1020},{id:'Sol',site:'West',start:960,end:1140}],
  breaks: {Rae:20,Kai:15,Ana:30,Sol:10,units:'unpaid minutes'},
  pay: {North:32,West:40,unit:'cents per paid minute'},
  incidents: [{ticket:71,start:520,end:550,site:'North',level:2},{ticket:74,start:735,end:775,site:'West',level:1},
    {ticket:75,start:760,end:810,site:'West',level:2},{ticket:76,start:1000,end:1030,site:'North',level:1}],
  limits: {maxMinutes:{1:25,2:45},billing:'A breach is strictly longer than the maximum.'},
  assets: [{id:'edge',v:7,site:'North',mb:900},{id:'db',v:6,site:'West',mb:2400},
    {id:'cache',v:5,site:'West',mb:160},{id:'jobs',v:6,site:'North',mb:610}],
  updates: {minimum:7,hold:['db'],reserveMB:250,availableMB:{West:410,North:1000}},
  notes: '工单 F38，优先级 P1，由 Lin 处理。工单 F41 从 P1 降至 P3，负责人改为 Pat。下次复核日期 2027-01-06。',
  queue: {P1:15,P2:90,P3:180,unit:'minutes until review'},
  currency: {rate:7,rule:'One source cent equals seven target cents. No additional fees.'},
}
export const cases = []
export const fields = {}
function add(name, docs, task, expected) {
  const sources = docs.split(' ')
  if (Object.hasOwn(fields,name) || sources.some(k=>!Object.hasOwn(packet,k))) throw new Error('Invalid task manifest')
  fields[name] = Object.fromEntries(Object.entries(expected).map(([k,v])=>[k,typeof v==='number'?'integer':typeof v]))
  const units = 'All monetary amounts are already in cents. Shift and incident times are minute offsets with inclusive starts and exclusive ends. '
  cases.push({ name, sources, task:units+task, expected, kind:sources.length===1?'routine':'multi' })
}
add('order-stage','orders','Return the cancelled order ID as id and its quantity as units.',{id:'A3',units:9})
add('active-stock','orders','Count confirmed order IDs (count) and sum their qty (units).',{count:3,units:23})
add('inventory','stock','给出 West 的 P 库存 p 及每种产品的安全库存 buffer。',{p:7,buffer:2})
add('last-mile','dispatch','Total Van units shipped (units) and number of Van dispatches (trips).',{units:9,trips:2})
add('received','returns','Sum accepted and pending separately.',{accepted:3,pending:1})
add('tariff','fees','For one Rail dispatch of 7 units find the total charge as cents.',{cents:86})
add('transfer','paid','Which reference had two transfers (ref) and how many cents in total (cents) for that reference?',{ref:'A2',cents:2430})
add('net-invoice','invoice','Return invoice number as ref and invoice total less credit in cents as net.',{ref:'I72',net:12140})
add('pending','bank','Give the pending amount as cents and its invoice as ref.',{cents:1340,ref:'I72'})
add('late-rate','rates','按原文日期给出 asOf 和 Retail 账户的滞纳金 late。',{asOf:'2026-12-16',late:105})
add('overlap','roster','Times are minutes. How many minutes do the two North shifts overlap? Return minutes.',{minutes:30})
add('meal','breaks','Give the longest break as minutes and the worker as id.',{minutes:30,id:'Ana'})
add('wages','pay','Return the cost of 150 paid minutes at West as cents.',{cents:6000})
add('longest','incidents','Find the longest incident, its numeric ticket and its duration in minutes.',{ticket:75,minutes:50})
add('borderline','limits','Does 45 minutes breach level 2 (breach)? Give the maximum for level 1 (max).',{breach:false,max:25})
add('host','assets','Find the largest asset by mb. Return id, site and v.',{id:'db',site:'West',v:6})
add('defer','updates','Return the single asset on hold as id and available West MB as mb.',{id:'db',mb:410})
add('ticket','notes','给出 F41 最新优先级 level、负责人 owner、复核日期 date，沿用原文格式。',{level:'P3',owner:'Pat',date:'2027-01-06'})
add('priority','queue','Return P2 review time as minutes and the difference P3 minus P2 as delta.',{minutes:90,delta:90})
add('exchange','currency','Convert 357 source cents, returning target cents as target.',{target:2499})

add('backlog','orders dispatch','For confirmed orders only, total unshipped quantities by SKU. Use p and q.',{p:4,q:2})
add('west-buy','orders stock','At West reserve every confirmed quantity against initial stock. Buy enough to keep the buffer for each SKU. How many P (p) and Q (q) to buy?',{p:1,q:4})
add('net-shipped','dispatch returns','Subtract accepted returns only. Give net units shipped by Rail (rail) and Van (van).',{rail:6,van:8})
add('charge','dispatch fees','Calculate charges for all dispatches. Give rail, van and total in cents.',{rail:94,van:198,total:292})
add('recognized','orders dispatch returns','Recognize only shipped units less accepted returns at the original unit price. Missing returns mean zero. Return revenue in cents as north and west by order site.',{north:1440,west:3680})
add('unpaid','orders paid','Use confirmed order totals, deduct all transfers. Give outstanding cents for each confirmed order using order IDs as keys.',{A1:1140,A2:1620,A4:300})
add('refund','orders returns currency','Convert accepted refunds at original unit prices into target cents. Return source and target totals.',{source:730,target:5110})
add('route-mix','dispatch orders fees','Find total shipped units for SKU P as units. Calculate all freight fees for P orders only as cents.',{units:14,cents:211})
add('allocated','orders stock dispatch','At West count initial stock less shipments by SKU. Do not subtract unshipped or buffer. Return p, q.',{p:1,q:0})
add('collection','invoice bank','Deduct credit and only cleared payments matching this invoice. Return cleared and remaining in cents.',{cleared:9410,remaining:2730})
add('overdue','invoice bank rates','Use total less credit and matching cleared payments. Add the account lateFlat once if unpaid and past due at asOf. Return days overdue (days) and final balance in cents (cents).',{days:2,cents:2850})
add('settlement','invoice bank currency','Convert the amount outstanding after credit and matching cleared payments to target cents. Return target.',{target:19110})
add('break-pay','roster breaks','Times are minutes. Subtract unpaid breaks from shift lengths. Give total paid minutes as north and west by site.',{north:520,west:405})
add('payroll','roster breaks pay','Times are minutes. Compute total wages in cents excluding unpaid breaks. Return north and west by site and total.',{north:16640,west:16200,total:32840})
add('clock','roster incidents','For incident 76, use the union of North shift intervals. How many incident minutes are covered (covered) and uncovered (gap)?',{covered:20,gap:10})
add('sla','limits incidents','Count breaches across all incidents as count. Sum excess minutes over the respective maximum for breached incidents only as excess.',{count:3,excess:25})
add('downtime','incidents roster','Merge overlapping West incidents. Return distinct affected minutes as minutes and the minutes of this union within Kai’s scheduled shift as kai.',{minutes:75,kai:75})
add('rollout','assets updates','Identify assets below minimum and outside hold. Give eligible count and total eligible asset size in mb. Use count and mb.',{count:2,mb:770})
add('space','assets updates','Each eligible update (below minimum, outside hold) needs asset mb. Subtract updates and one reserveMB per site from availableMB. Return remaining mb as north and west.',{north:140,west:0})
add('retriage','notes queue','按工单最终优先级计算复核时限。返回 F38、F41 这两个字段，值为分钟数，另给出两者差的绝对值 delta。',{F38:15,F41:180,delta:165})

export const id = 'operations-' + createHash('sha256').update(JSON.stringify({packet,cases,fields})).digest('hex')
