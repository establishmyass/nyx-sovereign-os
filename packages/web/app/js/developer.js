/** Repository jobs live beside the main Bot. They never use the chat draft, queue or model. */
import { call, newKey } from './api.js'
import { h, iconButton, isBackdropClick, toast } from './dom.js'
import { patchReview } from './developer-review.js'
import { isZh } from './i18n.js'

const t = (en, zh) => isZh() ? zh : en
const ended = new Set(['done','failed','expired','unknown','stopped'])
const labels = {
  queued:['Queued','等待派发'], sent:['Sent','已派发'], copying:['Preparing a copy','正在创建副本'],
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
  syntax:['File checks','文件检查'], build:['Workspace build','工作区编译'], types:['Test types','测试类型'],
  vitest:['Package tests','软件包测试'], 'desktop-types':['Desktop types','桌面端类型'], 'desktop-tests':['Desktop tests','桌面端测试'],
}
const label = key => names[key]?.[isZh() ? 1 : 0] || key
function evidence(job) {
  if (!job.areas?.length) return null
  const rows = Object.entries(job.checks || {}).map(([name,c]) => {
    const result = part => state(c[part]) + (c[part+'Count'] ? ' (' + c[part+'Count'] + ')' : '')
    return h('div',{},label(name)+' · '+result('before')+' → '+result('after'))
  })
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
  const message = h('p.error',{role:'alert'})
  const picker = h('select',{'aria-label':t('Work in','工作位置'),onchange:() => { clientKey = newKey(); showTarget() }})
  const description = h('small')
  const input = h('textarea',{rows:3,maxlength:12000,dir:'auto',placeholder:t('What should change in Nyx?','你想怎样改进 Nyx？'),
    'aria-label': t('Project instructions','项目指令'),oninput:()=>{ clientKey = newKey(); showTarget() }})
  const submit = h('button.primary',{type:'submit'})
  const cancel = h('button',{type:'button',hidden:true,onclick:reset}, t('Cancel edit','取消修改'))
  const history = h('div.dev-history')
  const form = h('form',{hidden:true,onsubmit: event => { event.preventDefault(); void send() }},
    picker,description,input,h('div.buttons',{},cancel,submit))
  const help = h('p')
  const panel = h('dialog.dev-panel',{'aria-label':title, onclick: event => { if (isBackdropClick(panel, event)) panel.close() }},
    h('header',{}, h('h2',{},title), iconButton('close','Close',()=>panel.close())),
    h('div.dev-actions',{}, h('b',{},'Nyx · Codex'),h('button.small',{type:'button',onclick:()=>{ void refresh(true) }},t('Refresh','刷新'))),
    help,form,message,history,build,
    h('small',{},t('The server keeps receipts and patches for 24 hours. Android changes also produce a test APK. Review before applying.','服务器保留回执和补丁 24 小时。修改 Android 时还会生成测试 APK。应用前请先审阅。')))
  document.body.append(panel,review)
  function selected() { return projects.find(p => p.grant === picker.value) }
  function showTarget() {
    const p = editing?.project ?? feedback?.project ?? selected()
    cancel.hidden = !editing && !feedback
    picker.hidden = !!editing || !!feedback
    submit.textContent = feedback ? t('Send feedback','发送修改意见') : editing ? t('Stop and restart','停止并重新执行') : t('Start task','开始任务')
    submit.disabled = sending || !input.value.trim() || !p || p.until <= Date.now()
    picker.disabled = sending || !projects.length
    input.disabled = cancel.disabled = sending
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
      ? where(p) + ' · ' + t('Replaces the whole instruction. Discards this run and starts from the same commit.','完整替换原指令，放弃当前运行，从相同提交重新开始。')
      : where(p) + ' · ' + scope + ' · ' + t('Granted until ','授权至 ') + when(p) + ' · ' + p.model + ' · Medium · ' + t('Uses ChatGPT on this computer. Codex reads the copy. No automatic merge.','使用该电脑的 ChatGPT 额度。Codex 读取项目副本，不会自动合并。'))
  }
  function reset() {
    editing = feedback = undefined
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
      if (editing) await call('/api/developer/change',{id:editing.id,revision:editing.revision,action:'replace',prompt})
      else await call('/api/tasks',{sessionId:'app-main',project:feedback?.project ?? selected(),text:prompt,clientKey,...(feedback?{review:feedback.id}:{})})
      if (closed) return
      reset()
      panel.close()
      toast(t('Task sent. You can keep chatting.','已派发任务，可继续对话。'))
      void refresh()
    } catch (error) { issue(error) } finally { sending = false; showTarget() }
  }
  function card(j, reviewState) {
    const actions = h('div.dev-actions')
    if (!ended.has(j.status) && j.status !== 'stopping') {
      actions.append(h('button.small',{type:'button',onclick:() => {
        if (sending) return
        feedback = undefined
        editing = j
        input.value = j.prompt
        form.hidden = false
        showTarget()
        input.focus()
      }},t('Edit instructions','修改指令')),h('button.small.danger',{type:'button',onclick:async () => {
        try {
          await call('/api/developer/change',{id:j.id,revision:j.revision,action:'stop'})
          if (editing?.id === j.id) reset()
          void refresh()
        } catch (error) { issue(error) }
      }},t('Stop','停止')))
    }
    if (reviewState?.available) {
      actions.append(h('button.small',{type:'button',onclick:()=>{
        if (sending) return
        if (!reviewFor(j)?.available) { renderHistory(); return }
        reset()
        feedback = j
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
    return h('article',{},
      h('div.dev-actions',{},h('b',{role:'status'},state(j.status)),h('small',{},j.id.slice(0,8)+' · v'+j.revision)),
      h('small',{dir:'auto'},where(j.project)),h('p',{dir:'auto'},j.prompt),
      j.parent ? h('small',{},t('Based on patch ','基于补丁 ')+j.parent.id.slice(0,8)+' · v'+j.parent.revision) : null,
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
    const current = JSON.stringify([jobs, reviews])
    if (current !== previous) {
      history.replaceChildren(...jobs.map((j,i) => card(j,reviews[i])))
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
      launch.hidden = !data.enabled && !job
      launch.textContent = job ? job.project.name + ' · ' + state(job.status) : title
      launch.title = job ? where(job.project) : title
      if (discover && JSON.stringify(projects) !== JSON.stringify(data.projects)) {
        const prior = picker.value
        projects = data.projects
        picker.replaceChildren(h('option',{value:''},t('Choose computer and project','选择电脑和项目')),
          ...projects.map(p => h('option',{value:p.grant,dir:'auto'},where(p)+' · '+when(p))))
        picker.value = projects.some(p=>p.grant===prior) ? prior : ''
        message.textContent = ''
      }
      form.hidden = !data.enabled || (!projects.length && !editing && !feedback)
      help.textContent = !data.enabled ? t('Check computer control, coding agents and device permissions in Settings.','请检查设置中的电脑操作、编程助手和设备权限。')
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
  return {launch,close:()=>{closed = true; clearTimeout(timer); panel.remove(); review.remove(); document.removeEventListener('visibilitychange',visible)}}
}
