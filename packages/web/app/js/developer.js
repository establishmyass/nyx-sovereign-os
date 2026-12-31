/** Repository jobs live beside the main Bot. They never use the chat draft, queue or model. */
import { call, newKey } from './api.js'
import { h, iconButton, isBackdropClick, toast } from './dom.js'
import { patchReview } from './developer-review.js'
import { isZh } from './i18n.js'

const t = (en, zh) => isZh() ? zh : en
const ended = new Set(['done','failed','expired','unknown','stopped'])
const labels = {
  queued:['Queued','等待派发'], sent:['Sent','已派发'], copying:['Preparing a copy','正在创建副本'],
  reviewing:['Nyx is reviewing the draft','Nyx 正在独立复查'],
  checking:['Testing the original','正在测试原提交'],editing:['Codex is editing','Codex 正在修改'],
  building:['Testing and building','正在测试并构建'], receiving:['Verifying files','正在接收并校验文件'],
  done:['Ready for review','等待审阅'], failed:['Failed','未完成'], stopped:['Stopped','已停止'],
  unknown:['No receipt · check the computer','未收到回执，请检查电脑'], expired:['Grant expired','授权已过期'],
  stopping:['Waiting for stop confirmation','等待电脑确认停止'],offline:['Disconnected · checking status only','连接中断，仅核对状态'],
  running:['Running','进行中'], passed:['Passed','通过'],
}
const state = value => labels[value]?.[isZh() ? 1 : 0] || '—'
const names = {
  server:['Server','服务端'], core:['Agent Core','智能体核心'], web:['Web','Web'], desktop:['Desktop','桌面端'],
  android:['Android','Android'], tools:['Tools','工具'], go:['Go','Go'], docs:['Docs','文档'],
  recall:['Recall counterexamples','搜索反例'],
  syntax:['File checks','文件检查'], build:['Workspace build','工作区编译'], types:['Test types','测试类型'],
  vitest:['Package tests','软件包测试'], 'desktop-types':['Desktop types','桌面端类型'], 'desktop-tests':['Desktop tests','桌面端测试'],
}
const label = key => names[key]?.[isZh() ? 1 : 0] || key
function evidence(job) {
  if (!job.areas?.length) return null
  const rows = Object.entries(job.checks || {}).map(([name,c]) => {
    const result = part => {
      const ms = c[part+'Ms']
      const duration = typeof ms==='number' ? ' · '+(ms/1000).toFixed(1)+t(' s',' 秒') : ''
      return state(c[part]) + (c[part+'Count'] ? ' (' + c[part+'Count'] + ')' : '') + duration
    }
    return h('div',{},label(name)+' · '+result('before')+' → '+result('after'))
  })
  if (job.checks?.recall?.after==='passed') rows.push(h('small',{},
    job.checks.recall.before==='failed' ? t('Recall failed on the original and passed on the patch.','搜索反例在原版失败，在补丁版通过。')
      : t('Recall passed on both versions. No failure reproduced.','两版均通过搜索反例，未复现故障。')))
  return h('details',{open:job.status==='failed'},h('summary',{},job.areas.map(label).join(' · ')+' — '+t('Checks','检查详情')),...rows)
}
const where = p => p.machine + ' · ' + p.name + ' @ ' + p.base.slice(0,9) + ' · ' + p.node.slice(-8)
const when = p => new Date(p.until).toLocaleTimeString(isZh() ? 'zh-CN' : 'en', {hour:'2-digit',minute:'2-digit'})

export function developerPanel() {
  let closed = false, generation = 0, timer = 0, clientKey = newKey(), sending = false
  /** @type {any[]} */
  let projects = []
  let enabled = false
  /** @type {any[]} */
  let jobs = []
  /** @type {any[] | undefined} */
  let reviewProjects
  const reviewFor = (job, now = Date.now()) => patchReview(job, reviewProjects, enabled, now, isZh())
  /** @type {any} */
  let editing, feedback
  let guiding = false
  const title = t('Project tasks','项目任务')
  const detail = h('pre',{dir:'auto'})
  const review = h('dialog.dev-panel',{'aria-label':t('Review patch','审阅补丁')},
    h('header',{},h('h2',{},t('Review patch','审阅补丁')),iconButton('close','Close',()=>review.close())),detail)
  const build = h('small')
  const launch = h('button.small.dev-launch', {type:'button',hidden:true,onclick:() => {
    reviewProjects = undefined
    renderHistory()
    showTarget()
    panel.showModal()
    void refresh(true)
  }}, title)
  const quick = h('div.dev-shortcuts')
  const strip = h('div.dev-strip',{hidden:true},launch,quick)
  const message = h('p.error',{role:'alert'})
  const picker = h('select',{'aria-label':t('Work in','工作位置'),onchange:() => { clientKey = newKey(); showTarget() }})
  const description = h('small')
  const mode = h('select',{'aria-label':t('How to work','工作方式'),onchange:()=>{clientKey=newKey(); showTarget()}},
    h('option',{value:'auto'},t('Let Nyx work independently','交给 Nyx 独立推进')),
    h('option',{value:'together'},t('Work together','一起工作')))
  const guidance = h('small')
  const input = h('textarea',{rows:3,maxlength:12000,dir:'auto',placeholder:t('What should change in Nyx?','你想怎样改进 Nyx？'),
    'aria-label': t('Project instructions','项目指令'),oninput:()=>{ clientKey = newKey(); showTarget() }})
  const submit = h('button.primary',{type:'submit'})
  const cancel = h('button',{type:'button',hidden:true,onclick:reset}, t('Cancel edit','取消修改'))
  const history = h('div.dev-history')
  const form = h('form',{hidden:true,onsubmit: event => { event.preventDefault(); void send() }},
    picker,description,mode,guidance,input,h('div.buttons',{},cancel,submit))
  const help = h('p')
  const panel = h('dialog.dev-panel',{'aria-label':title, onclick: event => { if (isBackdropClick(panel, event)) panel.close() }},
    h('header',{}, h('h2',{},title), iconButton('close','Close',()=>panel.close())),
    h('div.dev-actions',{}, h('b',{},'Nyx · Codex'),h('button.small',{type:'button',onclick:()=>{ void refresh(true) }},t('Refresh','刷新'))),
    help,form,message,history,build,
    h('small',{},t('The server keeps receipts and patches for 24 hours. Android changes also produce a test APK. Review before applying.','服务器保留回执和补丁 24 小时。修改 Android 时还会生成测试 APK。应用前请先审阅。')))
  document.body.append(panel,review)
  function selected() { return projects.find(p => p.grant === picker.value) }
  const occupied = p => p && jobs.some(j=>j.project.node===p.node && !ended.has(j.status))
  function showTarget() {
    const p = editing?.project ?? feedback?.project ?? selected()
    cancel.hidden = !editing && !feedback
    picker.hidden = !!editing || !!feedback
    mode.hidden = !p?.assisted
    mode.disabled = sending
    guidance.hidden = mode.hidden
    guidance.textContent = mode.value==='auto'
        ? t('Nyx checks its draft in a fresh session and can fix it once. Up to two Codex calls.','Nyx 另开会话复查初稿，可修正一轮。最多调用两次 Codex。')
        : t('One Codex call. Review the checked draft together and request changes when ready.','调用一次 Codex。检查后先交给你看，你可以继续提修改意见。')
    input.placeholder = guiding ? t('What should Nyx also consider?','还有什么要求？') : t('What should change in Nyx?','你想怎样改进 Nyx？')
    submit.textContent = guiding ? t('Add direction and resume','补充并继续') : feedback ? t('Send feedback','发送修改意见') : editing ? t('Stop and restart','停止并重新执行') : t('Start task','开始任务')
    submit.disabled = sending || !input.value.trim() || !p || p.until <= Date.now() || (!editing && occupied(p)) ||
      (guiding && editing.prompt.length + input.value.trim().length + 2 > 12000)
    picker.disabled = sending || !projects.length
    input.disabled = cancel.disabled = sending
    if (!editing && occupied(p)) {
      description.textContent = t('This computer is busy. Add direction on the active task, or wait for it to finish.','这台电脑正在工作。可向当前任务补充要求，或等它完成后再开始。')
      return
    }
    if (guiding) {
      const tooLong = editing.prompt.length + input.value.trim().length + 2 > 12000
      description.textContent = tooLong ? t('Combined instructions exceed 12,000 characters. Shorten or replace them.','合计超过 12,000 字符，请缩短或替换指令。')
        : where(p)+' · '+t('Keep the goal and restart with your addition. Resume a saved draft if available.','保留目标并重新执行。有已保存的草稿就从草稿继续。')
      return
    }
    if (feedback) {
      const review = reviewFor(feedback)
      if (!review?.available) {
        submit.disabled = true
        description.textContent = where(p) + ' · ' + review?.hint
        return
      }
      description.textContent = where(p) + ' · ' + t('Continue from patch ','继续修改补丁 ') + feedback.id.slice(0,8) +
        t('. A new task uses your ChatGPT allowance. The previous patch stays available.','。新任务会使用你的 ChatGPT 额度，原补丁仍可下载。')
      return
    }
    const scope = p?.protocol === 2 ? t('All Nyx modules','Nyx 各模块') : t('Older worker · Android only','旧执行端 · 仅 Android')
    description.textContent = !p ? '' : (editing
      ? where(p) + ' · ' + t('Discard this run and restart from its original starting point.','完整替换原指令，放弃本轮修改，从原起点重新开始。')
      : scope + ' · ' + t('Granted until ','授权至 ') + when(p) + ' · ' + p.model + ' · Medium · ' + t('Uses ChatGPT on the selected computer. No automatic merge.','使用所选电脑的 ChatGPT 额度，不会自动合并。'))
  }
  function reset() {
    editing = feedback = undefined
    guiding = false
    input.value = ''
    clientKey = newKey()
    showTarget()
  }
  function issue(error) {
    message.textContent = t('Check the project and connection. ','请检查授权与连接。') + (error instanceof Error ? error.message : '')
  }
  async function send() {
    const prompt = input.value.trim()
    if (sending || !prompt || (!editing && !feedback && !selected())) return
    if (feedback && !reviewFor(feedback)?.available) {
      showTarget()
      renderHistory()
      return
    }
    sending = true
    showTarget()
    try {
      if (editing) await call('/api/developer/change',{id:editing.id,revision:editing.revision,action:guiding?'guide':'replace',prompt,...(mode.hidden?{}:{mode:mode.value})})
      else await call('/api/tasks',{sessionId:'app-main',project:feedback?.project ?? selected(),text:prompt,clientKey,...(mode.hidden?{}:{mode:mode.value}),...(feedback?{review:feedback.id}:{})})
      if (closed) return
      reset()
      panel.close()
      toast(t('Task sent. You can keep chatting.','已派发任务，可继续对话。'))
      void refresh()
    } catch (error) { issue(error) } finally { sending = false; showTarget() }
  }
  function steer(j,add) {
    if (sending) return
    feedback = undefined
    editing = j
    guiding = add
    mode.value = j.mode ?? 'together'
    input.value = add ? '' : j.prompt
    form.hidden = false
    showTarget()
    input.focus()
  }
  const stopping = new Set()
  async function stop(j) {
    if (stopping.has(j.id)) return
    stopping.add(j.id)
    try {
      await call('/api/developer/change',{id:j.id,revision:j.revision,action:'stop'})
      if (editing?.id === j.id) reset()
      toast(t('Stop requested. Waiting for the computer.','已请求停止，等待电脑确认。'))
    } catch (error) {
      if (panel.open) issue(error)
      else toast(t('Stop not confirmed. Open project tasks to check the current run.','停止未确认，请打开项目任务检查当前进度。'))
    } finally {
      stopping.delete(j.id)
      void refresh()
    }
  }
  function card(j, reviewState) {
    const actions = h('div.dev-actions')
    if (!ended.has(j.status) && j.status !== 'stopping') {
      actions.append(h('button.small.danger',{type:'button',onclick:()=>stop(j)},t('Stop','停止')))
      if (j.project.assisted) actions.append(h('button.small',{type:'button',onclick:()=>steer(j,true)},t('Add direction','补充要求')))
      actions.append(h('button.small',{type:'button',onclick:()=>steer(j,false)},t('Edit instructions','修改指令')))
    }
    if (reviewState?.available) {
      actions.append(h('button.small',{type:'button',onclick:()=>{
        if (sending) return
        if (!reviewFor(j)?.available) { renderHistory(); return }
        reset()
        feedback = j
        mode.value = j.mode ?? 'together'
        form.hidden = false
        showTarget()
        input.focus()
      }},t('Request changes','继续修改')))
    }
    const download = kind => '/api/developer/download?' + new URLSearchParams({ id:j.id,revision:j.revision,kind })
    for (const file of j.files) {
      const url = download(file.kind)
      if (file.kind === 'patch') actions.append(h('button.small',{type:'button',onclick:async()=>{
        try {
          const response = await fetch(url,{cache:'no-store',credentials:'same-origin',redirect:'error'})
          if (!response.ok) throw Error(t('Patch unavailable.','补丁已不可用。'))
          const patch = await response.text()
          if (closed || !panel.open) return
          detail.textContent = patch
          review.showModal()
          detail.scrollTop = 0
        } catch (error) { issue(error) }
      }},t('Review patch','审阅补丁')))
      actions.append(h('a.button.small',{href:url,download:'Nyx-Developer.'+file.kind},
        file.kind === 'apk' ? t('Test APK','测试 APK') : t('Patch','补丁')))
      if (j.status === 'done' && file.kind === 'patch') {
        actions.append(h('a.button.small',{href:download('receipt'),download:'Nyx-Developer-receipt.json'},
          t('Receipt','验收回执')))
      }
    }
    return h('article',{data:{job:j.id}},
      h('div.dev-actions',{},h('b',{role:'status'},state(j.status)),h('small',{},j.id.slice(0,8)+' · v'+j.revision)),
      h('small',{dir:'auto'},where(j.project)),h('p',{dir:'auto'},j.prompt),
      j.parent ? h('small',{},t('Based on patch ','基于补丁 ')+j.parent.id.slice(0,8)+' · v'+j.parent.revision) : null,
      j.mode ? h('small',{},j.mode==='auto' ? t('Working independently','独立推进') : t('Working together','一起工作')) : null,
      j.carryFrom && typeof j.continued==='boolean' ? h('small',{},j.continued
        ? t('Resumed from a saved draft.','已接续保存的草稿。') : t('No draft yet. Restarted with both instructions.','尚无草稿，已合并指令重新开始。')) : null,
      j.review ? h('small',{},(j.review.draft==='failed'
        ? t('First draft failed · ','初稿未通过 · ')+j.review.failed.map(label).join(', ')+' · '
        : t('First draft passed · ','初稿检查通过 · '))+
        (j.review.outcome==='running'?state('reviewing'):j.review.outcome==='revised'
          ? t('Changed during review','复查后已修订') : t('Unchanged after review','复查后未改动'))) : null,
      evidence(j),
      j.before ? h('small',{},t('Tests before / after','修改前 / 后测试')+'  '+state(j.before)+' → '+state(j.after)) : null,
      j.note ? h('p',{dir:'auto'},j.note) : null,
      j.status==='receiving' ? h('small',{},Math.ceil(j.progress/1024)+' KiB') : null,
      j.diff ? h('pre',{dir:'auto'},j.diff) : null,
      reviewState ? h('small',{},reviewState.hint) : null,
      actions,
      j.files.length ? h('details',{},h('summary',{},'SHA-256'),j.files.map(f=>h('code',{},f.kind+' · '+f.sha256))) : null)
  }
  let previous = ''
  function renderHistory() {
    const now = Date.now()
    const reviews = jobs.map(j => reviewFor(j, now))
    const current = JSON.stringify([jobs.map(({updated:_updated,...rest})=>rest), reviews])
    if (current !== previous) {
      const expanded = new Set()
      for (const article of history.querySelectorAll('article')) {
        article.querySelectorAll('details').forEach((d,i)=>{ if (d.open) expanded.add(article.dataset.job+'-'+i) })
      }
      const cards = jobs.map((j,i)=>card(j,reviews[i]))
      for (const article of cards) article.querySelectorAll('details').forEach((d,i)=>{
        if (expanded.has(article.dataset.job+'-'+i)) d.open = true
      })
      history.replaceChildren(...cards)
      previous = current
    }
  }
  async function refresh(discover = false) {
    if (closed) return
    const seq = ++generation
    clearTimeout(timer)
    let busy = false
    try {
      const data = await call('/api/developer'+(discover ? '?projects=1' : ''))
      if (seq !== generation || closed) return
      build.textContent = t('Server build ','服务端构建 ') + data.build + ' · '
      enabled = data.enabled
      jobs = data.jobs
      reviewProjects = data.projects
      const job = jobs[0]
      busy = job && !ended.has(job.status)
      strip.hidden = launch.hidden = !data.enabled && !job
      const live = data.jobs.filter(j=>!ended.has(j.status))
      const controls = live.map(j=>[j.id,j.revision,j.status==='stopping']).toString()
      if (quick.dataset.tasks !== controls) {
        quick.dataset.tasks = controls
        quick.replaceChildren(...live.map(j=>{
          const name = live.length>1 ? ' · '+j.project.machine+' · '+j.id.slice(0,5) : ''
          const waiting = j.status==='stopping'
          return h('button.small.plain.danger',{type:'button',disabled:waiting,title:where(j.project),onclick:()=>stop(j)},
            (waiting?t('Stopping…','正在停止…'):t('Stop task','停止任务'))+name)
        }))
      }
      launch.textContent = job ? job.project.name + ' · ' + state(job.status) : title
      launch.title = job ? where(job.project) : title
      if (discover && JSON.stringify(projects) !== JSON.stringify(data.projects)) {
        const prior = picker.value
        projects = data.projects
        picker.replaceChildren(h('option',{value:''},t('Choose computer and project','选择电脑和项目')),
          ...projects.map(p => h('option',{value:p.grant,dir:'auto'},p.name+' @ '+p.base.slice(0,9)+' · '+p.machine+' · '+p.node.slice(-8))))
        picker.value = projects.some(p=>p.grant===prior) ? prior : (!prior && !input.value && projects.length===1 ? projects[0].grant : '')
        message.textContent = ''
      }
      const activeOnly = projects.length>0 && projects.every(occupied) && !editing && !feedback && !input.value
      form.hidden = !data.enabled || activeOnly || (!projects.length && !editing && !feedback)
      help.textContent = !data.enabled ? t('Check computer control, coding agents and device permissions in Settings.','请检查设置中的电脑操作、编程助手和设备权限。')
        : activeOnly ? t('Work continues in the background. Use the task below to steer or stop.','任务正在后台进行。可在下方补充要求、改向或停止。')
        : !projects.length && jobs.some(j => j.status === 'done') ? t('Check the original computer and grant before starting a new task.', '开始新任务前，请先检查原电脑和原授权。')
        : !projects.length ? t('Pair your Linux computer and choose “Allow Nyx project” from its tray menu, then refresh.','配对 Linux 电脑后，在其托盘菜单选择“授权 Nyx 项目”，再刷新。')
        : t('Work continues when you close this panel.','关闭此面板后，任务继续运行。')
      showTarget()
      renderHistory()
    } catch (error) {
      if (seq === generation && panel.open && !closed) {
        reviewProjects = []
        showTarget()
        renderHistory()
        issue(error)
      }
    } finally {
      if (!closed && generation === seq && !document.hidden && (!launch.hidden || panel.open)) {
        timer = window.setTimeout(()=>{ void refresh(panel.open) },busy ? 2200 : 15000)
      }
    }
  }
  const visible = () => { if (!document.hidden) void refresh(panel.open) }
  document.addEventListener('visibilitychange',visible)
  void refresh()
  return {launch:strip,close:()=>{closed = true; clearTimeout(timer); panel.remove(); review.remove(); document.removeEventListener('visibilitychange',visible)}}
}
