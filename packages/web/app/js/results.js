/** Owner-only search, including archived work. Never put a private search in the address bar. */
import { call } from './api.js'
import { botSession, botUrl } from './chats.js'
import { stageTransfer } from './transfer.js'
import { ask, go, h, icon, say, shortWhen } from './dom.js'
import { t } from './i18n.js'
import { goalFold } from './goals.js'
import { nothing, page } from './parts.js'
import * as live from './live.js'

async function handoff(/** @type {any} */ goal, /** @type {Map<string,string>} */ names) {
  const select = h('select', {name:'target', required:true, 'aria-label':'Destination bot'},
    h('option', {value:'',disabled:true,selected:true},'Choose a bot'),
    ...[...names].filter(([id])=>id!==goal.helper).map(([id,name])=>h('option',{value:'@'+id,dir:'auto'},name)))
  const result = h('textarea',{name:'result',rows:7,required:true,dir:'auto',maxlength:20000,'aria-label':'Result excerpt',value:goal.result.slice(0,20000)})
  let target
  const ready = await ask({
    title:'Continue with another bot',
    about:'Review the excerpt. Only this text will be attached as result.txt. You decide when to send it.',
    fields:[select,result],action:'Open draft',
    submit:async form=>{
      const chosen = String(form.get('target')).slice(1)
      if (!names.has(chosen) || chosen===goal.helper || !result.value.trim()) throw new Error(t('Choose a bot'))
      target = chosen
    },
  })
  if (ready && target!==undefined) {
    stageTransfer(botSession(target),result.value)
    go(botUrl(target))
  }
}

export function resultsScreen() {
  let generation = 0
  let offset = 0
  let closed = false
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const open = new Map()
  const items = h('div.stack', { 'aria-live': 'polite' })
  const search = h('input', { type:'search', maxlength:200, autocomplete:'off', placeholder:'Search tasks, results and files', 'aria-label':'Search tasks, results and files',
    oninput: () => { generation++; offset = 0; clearTimeout(timer); timer = setTimeout(refresh, 240) } })
  const bots = h('select', { 'aria-label':'All bots', onchange: () => { offset = 0; void refresh() } })
  const view = page({ title:'Completed work', about:'Includes archived work. File links check the original SHA-256.', back:'/library' },
    h('label.search', {}, icon('search'), search), bots, items)
  function move(/** @type {number} */ amount) { offset = Math.max(0,offset+amount); void refresh() }
  async function refresh() {
    if (closed) return
    const request = ++generation
    const choice = bots.value || '*'
    try {
      const data = await call('/api/library/results', { offset, search:search.value, ...(choice === '*' ? {} : {bot:choice.slice(1)}) })
      if (request !== generation || closed) return
      if (!data.items.length && offset > 0) { move(-12); return }
      const names = new Map([['','Nyx'], ...data.bots.map((/** @type {any} */ bot) => [bot.id, bot.name])])
      bots.replaceChildren(h('option', { value:'*' }, t('All bots')), ...[...names].map(([id,name]) => h('option', { value:'@'+id, selected:choice==='@'+id }, name)))
      if (bots.value !== choice) { offset = 0; void refresh(); return }
      items.replaceChildren(...data.items.map((/** @type {any} */ goal) => h('section', {},
        h('p.note', {dir:'auto'}, names.get(goal.helper) ?? goal.helper, ' · ', shortWhen(goal.updatedAt), ' · v'+goal.revision),
        h('div.card', {}, goalFold(goal,open,refresh)),
        goal.result && names.size>1 ? h('button.small', {type:'button',onclick:()=>handoff(goal,names)}, 'Continue with another bot') : '')),
        data.items.length ? '' : nothing('No matching work.'),
        h('div.buttons', {},
          offset ? h('button', { type:'button', onclick:()=>move(-12) }, 'Newer results') : '',
          data.more ? h('button', { type:'button', onclick:()=>move(12) }, 'Older results') : ''))
    } catch(error) {
      if (!closed && generation === request) { items.replaceChildren(nothing('This needs a connection.')); say(error) }
    }
  }
  const off = live.on('goals:changed', refresh)
  void refresh()
  return {el:view.el, close(){closed=true; clearTimeout(timer); off()}}
}
