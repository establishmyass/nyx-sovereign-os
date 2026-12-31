/** Start and steer projects in chat. Keep results and a direct stop control available without the model. */
import { call } from './api.js'
import { h, iconButton, isBackdropClick, toast } from './dom.js'
import { patchReview } from './developer-review.js'
import { isZh } from './i18n.js'

const t = (en, zh) => isZh() ? zh : en
const ended = new Set(['done','report','failed','expired','unknown','stopped'])
const labels = {
  queued:['Queued','等待派发'], sent:['Sent','已派发'], copying:['Preparing a copy','正在创建副本'],
  reviewing:['Nyx is reviewing the draft','Nyx 正在独立复查'],
  checking:['Testing the original','正在测试原提交'],editing:['Codex is editing','Codex 正在修改'],
  building:['Testing and building','正在测试并构建'], receiving:['Verifying files','正在接收并校验文件'],
  report:['Read-only report · no changes','只读报告 · 未修改项目'],
  done:['Verified patch · not applied or committed','补丁已验证 · 未应用或提交'], failed:['Failed','未完成'], stopped:['Stopped','已停止'],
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

export function developerPanel() {
  let closed = false, generation = 0, timer = 0
  let enabled = false
  /** @type {any[]} */
  let jobs = []
  /** @type {any[] | undefined} */
  let reviewProjects
  const reviewFor = (job, now = Date.now()) => patchReview(job, reviewProjects, enabled, now, isZh())
  const title = t('Project tasks','项目任务')
  const detail = h('pre',{dir:'auto'})
  const review = h('dialog.dev-panel',{'aria-label':t('Review patch','审阅补丁')},
    h('header',{},h('h2',{},t('Review patch','审阅补丁')),iconButton('close','Close',()=>review.close())),detail)
  const build = h('small')
  const launch = h('button.small.dev-launch', {type:'button',hidden:true,onclick:() => {
    reviewProjects = undefined
    renderHistory()
    panel.showModal()
    void refresh(true)
  }}, title)
  const quick = h('div.dev-shortcuts')
  const strip = h('div.dev-strip',{hidden:true},launch,quick)
  const message = h('p.error',{role:'alert'})
  const history = h('div.dev-history')
  const help = h('p')
  const panel = h('dialog.dev-panel',{'aria-label':title, onclick: event => { if (isBackdropClick(panel, event)) panel.close() }},
    h('header',{}, h('h2',{},title), iconButton('close','Close',()=>panel.close())),
    h('div.dev-actions',{}, h('b',{},'Nyx · Codex'),h('button.small',{type:'button',onclick:()=>{ void refresh(true) }},t('Refresh','刷新'))),
    help,message,history,build,
    h('small',{},t('The server keeps receipts and patches for 24 hours. Android changes also produce a test APK. Review before applying.','服务器保留回执和补丁 24 小时。修改 Android 时还会生成测试 APK。应用前请先审阅。')))
  document.body.append(panel,review)
  function issue(error) {
    message.textContent = t('Check the project and connection. ','请检查授权与连接。') + (error instanceof Error ? error.message : '')
  }
  const stopping = new Set()
  async function stop(j) {
    if (stopping.has(j.id)) return
    stopping.add(j.id)
    try {
      await call('/api/developer/change',{id:j.id,revision:j.revision,action:'stop'})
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
      j.carryFrom && typeof j.continued==='boolean' ? h('small',{},j.continued
        ? t('Resumed from a saved draft.','已接续保存的草稿。') : t('No draft yet. Restarted with both instructions.','尚无草稿，已合并指令重新开始。')) : null,
      j.review ? h('small',{},(j.review.draft==='failed'
        ? t('First draft failed · ','初稿未通过 · ')+j.review.failed.map(label).join(', ')+' · '
        : t('First draft passed · ','初稿检查通过 · '))+
        (j.review.outcome==='running'?state('reviewing'):j.review.outcome==='revised'
          ? t('Changed during review','复查后已修订') : t('Unchanged after review','复查后未改动'))) : null,
      evidence(j),
      j.before ? h('small',{},t('Tests before / after','修改前 / 后测试')+'  '+state(j.before)+' → '+state(j.after)) : null,
      j.draftAvailable ? h('small',{},t('Draft on the original computer. Ask Nyx to correct it before another job starts or the grant expires.', '草稿保留在原电脑。请在开始其他任务或授权到期前让 Nyx 继续修改。')) : null,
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
      if (job) launch.replaceChildren(h('span',{dir:'auto'},job.project.name),' · ',state(job.status))
      else launch.textContent = title
      launch.title = job ? where(job.project) : title
      if (discover) {
        message.textContent = ''
        const projects = data.projects ?? []
        help.textContent = !data.enabled ? t('Check computer control, coding agents and device permissions in Settings.','请检查设置中的电脑操作、编程助手和设备权限。')
        : !projects.length && jobs.some(j => j.status === 'done') ? t('Check the original computer and grant before starting a new task.', '开始新任务前，请先检查原电脑和原授权。')
        : !projects.length ? t('Pair your Linux computer and choose “Allow Nyx project” from its tray menu, then refresh.','配对 Linux 电脑后，在其托盘菜单选择“授权 Nyx 项目”，再刷新。')
        : t('Tell Nyx in chat what to do or change. Uses the selected computer’s ChatGPT allowance. No automatic merge.','直接在对话里交代任务或改变方向。使用执行电脑的 ChatGPT 额度，不会自动合并。')
        if (data.enabled) for (const p of projects) help.append(h('small',{},'\n'+where(p)+t(' · Granted until ',' · 授权至 ')+new Date(p.until).toLocaleTimeString()))
      }
      renderHistory()
    } catch (error) {
      if (seq === generation && panel.open && !closed) {
        reviewProjects = []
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
  return {launch:strip,refresh:visible,close:()=>{closed = true; clearTimeout(timer); panel.remove(); review.remove(); document.removeEventListener('visibilitychange',visible)}}
}
