/**
 * Bilingual Chinese / English support for the Nyx everyday app.
 * English stays verbatim when active language is `en`, so CI and English browsers see zero change.
 */

/** @typedef {'auto' | 'zh' | 'en'} LangMode */
/** @typedef {'zh' | 'en'} AppLang */

const LANG_KEY = 'nyx.lang'

/** Sync `?lang=zh|en` from the URL into localStorage and cookie once on startup. */
if (typeof window !== 'undefined' && typeof location !== 'undefined') {
  try {
    const wanted = new URLSearchParams(location.search).get('lang')
    if (wanted === 'zh' || wanted === 'en') {
      localStorage.setItem(LANG_KEY, wanted)
      document.cookie = `nyx_lang=${wanted}; Path=/; Max-Age=31536000; SameSite=Lax`
    }
  } catch {
    // Storage/cookie may be disabled in strict privacy modes.
  }
}

/** @returns {LangMode} */
export function getLangMode() {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(LANG_KEY)
      if (saved === 'zh' || saved === 'en') return saved
    }
    if (typeof document !== 'undefined') {
      const match = /(?:^|;\s*)nyx_lang=(zh|en)\b/.exec(document.cookie ?? '')
      if (match?.[1] === 'zh' || match?.[1] === 'en') return match[1]
    }
  } catch {
    // Ignore storage access errors.
  }
  return 'auto'
}

/** @returns {AppLang} */
export function currentLang() {
  const mode = getLangMode()
  if (mode === 'zh' || mode === 'en') return mode
  if (typeof navigator !== 'undefined' && String(navigator.language ?? '').toLowerCase().startsWith('zh')) {
    return 'zh'
  }
  return 'en'
}

export const isZh = () => currentLang() === 'zh'

if (typeof document !== 'undefined') {
  document.documentElement.lang = isZh() ? 'zh-CN' : 'en'
}

/** @param {LangMode} mode */
export function setLangMode(mode) {
  try {
    if (mode === 'auto') {
      localStorage.removeItem(LANG_KEY)
      document.cookie = 'nyx_lang=; Path=/; Max-Age=0; SameSite=Lax'
    } else {
      localStorage.setItem(LANG_KEY, mode)
      document.cookie = `nyx_lang=${mode}; Path=/; Max-Age=31536000; SameSite=Lax`
    }
  } catch {
    // Ignore storage errors.
  }
  if (typeof document !== 'undefined') document.documentElement.lang = currentLang() === 'zh' ? 'zh-CN' : 'en'
  if (typeof location !== 'undefined') location.reload()
}

/** @type {Readonly<Record<string, string>>} */
const ZH = {
  // Navigation & common
  Chat: '对话',
  Activity: '动态',
  Library: '资料库',
  Nyx: 'Nyx',
  Devices: '设备',
  Screens: '导航',
  Save: '保存',
  Saved: '已保存',
  Cancel: '取消',
  Close: '关闭',
  Done: '完成',
  Add: '添加',
  Create: '创建',
  Change: '修改',
  Rename: '重命名',
  Delete: '删除',
  Remove: '移除',
  Open: '打开',
  Back: '返回',
  More: '更多',
  Copy: '复制',
  Test: '测试',
  Try: '试一下',
  Connect: '连接',
  Disconnect: '断开',
  Continue: '继续',
  Finish: '完成',
  Install: '安装',
  Pause: '暂停',
  'Go on': '继续',
  Stop: '停止',
  Send: '发送',
  Approve: '批准',
  Deny: '拒绝',
  No: '拒绝',
  Off: '关闭',
  On: '开启',
  'Turn on': '开启',
  'Turn off': '关闭',
  'Set up': '设置',
  'Show more': '显示更多',
  'Nothing found.': '没有找到。',
  'Nothing here yet.': '这里还没有内容。',
  'Nothing fits.': '没有匹配项。',
  'Name': '名称',
  'Kind': '类型',
  'Search': '搜索',
  'Yes': '是',
  'Always': '总是允许',
  'Ask': '先询问',
  'Never': '禁止',
  'Auto': '跟随浏览器',
  'English': 'English',
  '中文': '中文',
  'Language': '语言',
  'Colors': '外观主题',
  'Device': '跟随系统',
  'Dark': '深色',
  'Light': '浅色',
  'This device': '此设备',
  'Advanced view': '专业全控舱',
  'Advanced cockpit': '打开专业全控舱',
  'Every setting, plugin, connection and log': '全部参数、插件、连接与日志',
  'Full 29-provider routing, OAuth PKCE & studio tools': '完整 29 家预设路由、OAuth PKCE 与工作室工具',

  // Chat screen
  'Chats': '对话列表',
  'New chat': '新对话',
  'Your chats': '你的对话',
  'Close the list': '关闭列表',
  'Search your chats': '搜索对话',
  'Show earlier messages': '加载更早的消息',
  'Changing your last message': '正在修改上一条消息',
  'Leave it as it was': '放弃修改',
  'Add a file': '添加文件',
  'Dictate': '语音输入',
  'Stop dictating': '停止听写',
  'Voice call': '语音通话',
  'Here for you': '随时待命',
  'Working on it': '正在处理',
  'Waiting for your answer': '等待你确认',
  'Offline. You can read, and write for later.': '当前离线。仍可阅读或写下消息待联网发送。',
  'Next': '排队中',
  'Sending': '发送中',
  'Will send when you\'re back online': '联网后自动发送',
  'Try again': '重试',
  'Ask me something, or give me something to do.': '问我点什么，或者直接交代任务。',
  'Before I can answer, I need a key for an AI model. ': '开始回答前，我需要一个 AI 模型密钥。',
  'Add it here': '去添加',
  'What can you do for me?': '你能帮我做什么？',
  'Remember that I like short answers': '记住我喜欢简短的回答',
  'Every weekday at 8, tell me what I planned for the day': '每个工作日早上 8 点告诉我当天的安排',
  'This chat': '当前对话',
  'Save as a file': '导出为文件',
  'Save the name': '保存名称',
  'Delete this chat?': '删除这个对话？',
  'Nyx has no AI model yet. Add a key under Nyx, AI model.': '还没配置 AI 模型，请到「Nyx → AI 模型」添加密钥。',
  'The AI model refused the key. Check it under Nyx, AI model.': 'AI 模型拒绝了这个密钥，请到「Nyx → AI 模型」检查。',
  'The AI account has no money left. Top it up with the provider, then try again.': 'AI 账户余额不足，请充值后再试。',
  'The AI model is getting too many requests. Please try again in a minute.': '请求太频繁，请稍后再试。',
  'Today\'s spending limit is reached.': '今日费用上限已达到。',
  'Her thoughts': '思考过程',
  'No output': '无输出',

  // Voice call
  'Connecting': '连接中',
  'Speaking': '正在说话',
  'Listening': '正在倾听',
  'Thinking': '思考中',
  'Muted': '已静音',
  'Mute': '静音',
  'Unmute': '取消静音',
  'Hang up': '挂断',
  'She needs your answer on the screen': '请在屏幕上点选确认',
  'A call needs a way to turn speech into text. Add one on the Nyx screen, under Voice.': '语音通话需要语音识别服务。请到「Nyx → 语音」配置，或换用支持语音识别的浏览器。',
  'Nyx can\'t be reached right now.': '暂时连不上 Nyx。',
  'Sorry, that didn\'t work. You can see why in the chat.': '抱歉，刚才没能成功，详情可以在对话中查看。',
  'Dictation needs an OpenAI or Gemini key, your own speech server, or a browser with built-in speech recognition.': '听写需要 OpenAI / Gemini 密钥、自建语音服务，或支持内置语音识别的浏览器。',

  // Activity screen
  'Waiting for its turn': '排队等待中',
  'Working': '执行中',
  'Didn\'t work': '未成功',
  'Stopped': '已停止',
  'Cut off by a restart': '因重启中断',
  'Waiting for you': '等待你处理',
  'Nothing needs you right now.': '现在没有需要你处理的事项。',
  'Working on': '正在进行',
  'Projects': '长期任务',
  'Promised': '待办承诺',
  'Recently': '最近记录',
  'Spent on AI today': '今日 AI 开销',
  'There is no daily limit.': '当前未设每日上限。',
  'Stop this': '停止',
  'Answer': '回复',
  'Your answer': '你的回复',
  'Your answer, or leave it empty to let her try again': '输入回复，或留空让她重试',
  'Give up': '放弃',
  'Give this project up?': '放弃这个任务？',
  'Mark as done': '标记完成',
  'Activity needs a connection the first time.': '首次打开动态页需要联网。',

  // Questions & drafts
  'Nyx asks': 'Nyx 请求确认',
  'She needs you in her browser': '需要你接管她的浏览器',
  'You said yes.': '你已同意。',
  'You said yes, and it is done.': '你已同意，且已执行完成。',
  'You said no.': '你已拒绝。',
  'The time ran out, so she didn\'t do it.': '已超时，未执行。',
  'Withdrawn, because the turn was stopped.': '本轮已停止，请求已撤回。',
  'Answered.': '已处理。',
  'It was answered already.': '这个请求已经被处理过了。',
  'Approve, and don\'t ask again for this kind of step in this chat for 30 minutes': '批准，且本对话内 30 分钟内同类操作不再询问',
  'Mail': '邮件',
  'Sent.': '已发送。',
  'New event': '新建日程',
  'Add it': '添加日程',
  'It is in your calendar.': '已加入日历。',
  'Remove an event': '删除日程',
  'Remove it': '删除',
  'Removed.': '已删除。',
  'Prepared for you': '已为你准备好',
  'Approved.': '已批准。',
  'Don\'t send': '不发送',
  'No subject': '无主题',
  'From': '发件人',
  'To': '收件人',
  'Cc': '抄送',
  'Hidden copy': '密送',
  'Subject': '主题',
  'Text': '正文',
  'When': '时间',
  'Where': '地点',
  'Notes': '备注',
  'Repeats': '重复',
  'Calendar': '日历',
  'Event': '日程',
  'Careful': '注意',
  'Title': '标题',

  // Default policy group labels
  'Run commands on the server': '在服务器上运行命令',
  'Run commands on your other devices': '在你的其他设备上运行命令',
  'Change files outside her workspace': '修改工作区之外的文件',
  'Add tools and plugins': '添加工具和插件',
  'Message other people': '给其他人发消息',
  'Move your mail to another folder': '移动你的邮件到其他文件夹',
  'Make a link that anybody can open': '生成任何人都能打开的公开分享链接',
  'Control locks, alarms and other home devices': '控制门锁、警报等智能家居设备',
  'Approve something she proposed herself': '批准她自己发起的提议',

  // Nyx settings screen
  'Change her face': '换脸',
  'Who she is': '她是谁',
  'Her name': '她的名字',
  'She calls you': '她对你的称呼',
  'Character': '性格角色',
  'Mood': '当前情绪',
  'How close she is with you': '默契与亲密程度',
  'What she should always keep in mind': '她始终要记住的准则',
  'For example: Keep answers short. Ask before you change my calendar.': '例如：回答尽量简短；改动我的日程前先问我。',
  'She reads this before every answer.': '每次回答前她都会先读这段话。',
  'Warm companion': '温暖伙伴',
  'Close, caring and easy to talk with': '亲近贴心，轻松好聊',
  'Chief of staff': '首席幕僚',
  'Organized, direct and one step ahead': '条理清晰，直接高效，想你所想',
  'Clever partner': '极客搭档',
  'Playful, technical and on your side': '俏皮懂技术，永远站在你这边',
  'Quiet operator': '冷静干员',
  'Few words, gets things done': '话不多，把事办妥',
  'Balanced': '平衡',
  'Playful': '俏皮',
  'Gentle': '温柔',
  'Lively': '热情',
  'Focused': '专注',
  'Polite': '礼貌',
  'Friendly': '友好',
  'Familiar': '熟悉',
  'Very close': '非常亲密',
  'What she may do': '权限控制',
  'Always: she does it without asking. Ask: she shows you the exact step first. Never: she can\'t do it. A few dangerous commands stay blocked either way.': '「总是允许」：直接执行；「先询问」：先给你看具体步骤；「禁止」：不允许执行。少数高危命令始终拦截。',
  'What she remembers': '她的记忆',
  'Search her memory': '搜索她的记忆',
  'Teach her something': '教她记住一件事',
  'Change this memory': '修改这条记忆',
  'What she should remember': '要记住的内容',
  'Always in mind': '始终置顶',
  ' Always keep it in mind': ' 始终置顶记忆',
  'Forget this': '忘掉它',
  'Forget this?': '确定忘掉这条记忆吗？',
  'Forget': '忘掉',
  'She hasn\'t learned anything yet.': '她还没有记住任何东西。',
  'About you': '关于你',
  'What you like': '你的偏好',
  'Goal': '目标',
  'People': '人物关系',
  'Project': '项目',
  'Routine': '习惯规律',
  'What happened': '过往经历',
  'Good to know': '知识备注',

  // AI Model & OAuth Plan Sign-In
  'AI model': 'AI 模型',
  'She thinks with a model from a provider, using your own key. What you write goes to that provider.': '她使用你提供的密钥或订阅调用对应模型，对话内容会发送给该厂商。',
  'Provider': '当前厂商',
  'How she thinks': '思考档位',
  'Fast': '快速',
  'Mixed': '混合',
  'Best': '最强',
  'Set in the advanced view': '当前在专业全控舱中自定义',
  'Fast is the cheapest. Mixed uses the stronger model for research and design. Best uses it for everything and costs more.': '「快速」最省钱；「混合」在研究和设计时自动用更强模型；「最强」全程用主力旗舰。',
  'Key saved': '已保存密钥',
  'No key': '未配置',
  'Add key': '添加密钥',
  'Token saved': '已保存令牌',
  'No token': '未配置',
  'Add token': '添加令牌',
  'Plan sign-in (OAuth)': '订阅计划 OAuth 登录',
  'Use personal subscriptions like Claude Max, ChatGPT Pro, Gemini Ultra or GitHub Copilot. Some providers restrict third-party apps; check their terms first.': '启用后可使用 Claude Max、ChatGPT Pro、Gemini Ultra、GitHub Copilot 等订阅凭证。部分厂商限制第三方调用，请自行确认条款。',
  'Sign in': '登录',
  'Sign in with GitHub Copilot': '使用 GitHub Copilot 登录',
  'Waiting for GitHub…': '等待 GitHub 授权…',
  'Signed in.': '登录成功。',
  'Daily limit': '每日预算上限',
  'None. She can spend as much as the work takes.': '不限制，按实际任务消耗。',
  'Dollars per day': '每日美元上限',
  'In US dollars, by the prices of the providers. When it is used up, she waits until the next day (UTC). 0 means no limit.': '按各厂商 API 定价估算（美元），用完后等到次日（UTC）恢复，0 表示不限。',
  'Test the connection': '测试连接',
  'Key': '密钥',
  'Address': '地址',
  'It is stored encrypted on your server and never shown again. Leave it empty to remove the key.': '将加密保存在你的服务器上，不会再次明文展示。留空保存即可移除。',
  'Its address, for example http://192.168.1.20:8888. Its settings must allow the format "json". Leave it empty to stop using it.': '服务地址（例如 http://192.168.1.20:8888），需允许返回 json 格式。留空即可停用。',

  // Web search & voice
  'Web search': '联网搜索',
  'Your own SearXNG server': '自建 SearXNG 搜索服务',
  'Brave Search': 'Brave Search',
  'Tavily': 'Tavily',
  'She uses the first of these that is set up, and the next one when it fails.': '她会优先使用第一个已配置的搜索引擎，失败时自动切换下一个。',
  'Without a key she asks DuckDuckGo, which often turns away servers. One of these makes it reliable.': '未配置时默认走 DuckDuckGo，但机房 IP 经常被拒；建议配一个更稳定。',
  'The most private way: a search program on a computer of yours.': '最私密的方式：部署在自己电脑或服务器上的搜索服务。',
  'Has its own index. Needs a key from Brave.': '独立索引，需要 Brave API 密钥。',
  'Made for AI. Needs a key from Tavily.': '专为 AI 优化，需要 Tavily API 密钥。',
  'Try a search': '测试搜索',
  'Searching…': '搜索中…',
  'Voice': '语音',
  'Speed': '语速',
  'Slow': '慢',
  'Normal': '正常',
  'Very fast': '很快',
  'For calls, dictation and reading aloud. The voice and its speed count for this device only.': '用于语音通话、听写和朗读；音色与语速仅对当前设备生效。',
  'This device\'s own voice': '此设备系统声音',
  'The voice from your server': '服务器自建语音',
  'Hear it': '试听',
  'Listen': '播放',
  'Understanding you': '语音识别',
  'Your own speech server': '自建语音服务',
  'The provider whose key you saved. Your recordings go there.': '使用你保存的厂商密钥识别语音（录音会发给对应厂商）。',
  'This browser\'s built-in speech recognition (add an OpenAI or Gemini key, or your own speech server, for private audio)': '使用当前浏览器内置语音识别（零密钥可用；如需私密离线请配自建语音服务或 OpenAI / Gemini 密钥）',
  'Needs an OpenAI or Gemini key, or your own speech server. DeepSeek can\'t do it.': '需要 OpenAI / Gemini 密钥或自建语音服务（DeepSeek 不支持语音识别）。',
  'Turns speech into text': '语音转文字地址 (STT)',
  'Makes her voice': '文字转语音地址 (TTS)',
  'With programs such as whisper.cpp and Kokoro on a computer of yours that Nyx can reach, no recording goes to a provider. Any server with OpenAI\'s speech addresses works. Leave a field empty to use the key you saved.': '在 Nyx 能访问的电脑上运行 whisper.cpp / Kokoro 等兼容 OpenAI 语音接口的服务，录音无需出境。留空则回退至已保存的密钥。',

  // Quiet hours & apps
  'Quiet hours': '免打扰时段',
  'She keeps alerts for later, unless something is urgent or waits for your answer.': '非紧急且无需你立即确认的通知会暂存到时段结束后推送。',
  'Until': '结束',
  'Use this one': '改用当前时区',
  'Other apps': '其他聊天渠道',
  'In these apps she answers only the accounts that you allow.': '在这些应用里她只回复白名单允许的账号。',
  'Not connected': '未连接',
  'Connected, but she answers nobody yet. Add your account.': '已连接，但白名单为空，暂时不会回复任何人。',

  // Plans, Crew, Library, Accounts, Devices
  'Planned': '自动计划',
  'New plan': '新建计划',
  'This plan': '编辑计划',
  'What she does': '执行内容',
  'Do it now': '立即执行',
  'What should she do by herself?': '你想让她自动做什么？',
  'Morning brief': '晨间简报',
  'Your day, before it starts': '开始一天前先看重点',
  'Check-ins': '定时巡检',
  'Only when something needs you': '只在有事需要你时打扰',
  'When mail comes': '收到邮件时',
  'She reads it first': '她先帮你看一遍',
  'Look at tomorrow': '晚间预览明日',
  'In the evening, so the morning is easy': '睡前看一眼明天日程',
  'Weekly review': '每周复盘',
  'What got done, what is next': '总结成果与下周重点',
  'Something else': '自定义',
  'Your own words, your own time': '自己写内容和时间',
  'Playbooks': '操作手册 (Playbooks)',
  'New playbook': '新建手册',
  'Helpers': '专职分身 (Helpers)',
  'New helper': '招募分身',
  'Talk': '对话',
  'New tracker': '新建追踪表',
  'Files in her workspace': '工作区文件',
  'Mail and calendar': '邮箱与日历',
  'Nothing connected yet': '尚未连接',
  'Another account': '再连接一个账号',
  'Connect an account': '连接账号',
  'Signed in': '已登录设备',
  'Remove a device that you lost or no longer use.': '移除丢失或不再使用的设备。',
  'Sign-in': '登录与安全',
  'Password': '密码',
  'Changing it signs out your other devices': '修改后其他设备需要重新登录',
  'Authenticator app': '验证器 App',
  'Move the codes to a new phone': '迁移到新手机',
  'Move': '迁移',
  'Recovery codes': '恢复码',
  'New codes': '重新生成',
  'Backups': '备份',
  'Every night on her server': '每晚服务器自动备份',
  'The first one comes tonight.': '首次自动备份将在今晚生成。',
  'A copy for you': '导出离线副本',
  'Keep it somewhere else, in case the server breaks': '存到其他地方，防止服务器损坏',
  'Save a copy': '下载副本',
  'Your computers': '你的电脑节点',
  'Connect a computer': '配对电脑',
  'For an AI model at home, or to show her your screen': '接入本地模型算力，或让她协同看你的屏幕',
  'Her address': '访问地址',
  'Sign out': '退出登录',
  'Sign out here?': '确定在这台设备退出登录？',
  'The chats kept on this device for reading offline are deleted. Everything stays on your server.': '本机离线缓存的对话会被清空，服务器上数据完整保留。',
  'Install the app': '安装应用',
  'Alerts on this device': '本机推送通知',
  'Off. Turn them on to approve steps from anywhere.': '未开启。开启后可在任意地方接收确认弹窗。',
  'On. She asks you here when something needs your yes.': '已开启。需要你确认时会在这里通知你。',
  'Blocked in the browser\'s site settings. Allow notifications there first.': '浏览器已拦截通知，请先在站点设置中允许。',
  'This browser has none. On an iPhone, add Nyx to the Home Screen first.': '此浏览器不支持推送；iPhone 请先添加到主屏幕。',
  'The desktop app shows them while it runs.': '桌面客户端运行时会直接发送系统通知。',
  'This app': '桌面客户端',
  'Shortcut': '全局快捷键',
  'Start with the computer, in the background': '开机后台自启',
  'Server': '服务器地址',
  'Use another': '更换服务器',
  'Connected': '已连接',
  'Open the advanced view': '打开专业全控舱',
  'View full cockpit with all 29 providers, plugins and logs': '包含全部 29 家厂商、插件工坊、画布与日志',
}

/** @type {[RegExp, (...groups: string[]) => string][]} */
const ZH_PATTERNS = [
  [/^Message (.+)$/, name => `给 ${name} 发消息`],
  [/^Hi, I'm (.+)$/, name => `你好，我是 ${name}`],
  [/^From (.+)$/, place => `来自 ${place}`],
  [/^from (.+)$/, place => `来自 ${place}`],
  [/^(.+), a helper$/, name => `${name}（分身助手）`],
  [/^Talk with (.+)$/, name => `和 ${name} 对话`],
  [/^Call with (.+)$/, name => `与 ${name} 通话`],
  [/^More about "(.+)"$/, title => `关于“${title}”的更多操作`],
  [/^Delete "(.+)"\?$/, title => `确定删除“${title}”？`],
  [/^Remove (.+)$/, name => `移除 ${name}`],
  [/^Rename (.+)$/, name => `重命名 ${name}`],
  [/^Disconnect (.+)\?$/, name => `断开 ${name}？`],
  [/^Disconnect (.+)$/, name => `断开 ${name}`],
  [/^Change (.+)$/, name => `修改 ${name}`],
  [/^Set up (.+)$/, name => `配置 ${name}`],
  [/^Asking (.+)…$/, name => `正在测试 ${name}…`],
  [/^(.+) answers, and your key works\.$/, name => `${name} 响应正常，密钥可用。`],
  [/^It didn't work: (.+)$/, reason => `连接失败：${reason}`],
  [/^It works, with (.+)\.$/, withWho => `搜索正常（使用 ${withWho}）。`],
  [/^She stops using paid models at \$(.+) a day\.$/, usd => `每日付费模型消耗达到 $${usd} 时自动暂停。`],
  [/^She stops at \$(.+) a day\.$/, usd => `每日达到 $${usd} 时暂停。`],
  [/^Last used (.+) from (.+)$/, (when, ip) => `上次使用：${when}（${ip}）`],
  [/^Last used (.+)$/, when => `上次使用：${when}`],
  [/^Last seen (.+)$/, when => `上次在线：${when}`],
  [/^(\d+) waiting for you$/, n => `${n} 项等待处理`],
  [/^(\d+) left$/, n => `剩余 ${n} 个`],
  [/^(\d+) of (\d+) steps done$/, (a, b) => `已完成 ${a}/${b} 步`],
  [/^(\d+) steps?$/, n => `${n} 步`],
  [/^(\d+) rows?$/, n => `${n} 行`],
  [/^She waits until (.+)\. Without an answer she won't do it\.$/, when => `她会等待到 ${when}，超时未回复则不会执行。`],
  [/^Connected\. (\d+) accounts? allowed\.$/, n => `已连接，允许 ${n} 个账号。`],
  [/^Last: (.+), (.+)\. She keeps the last seven\.$/, (when, size) => `上次备份：${when}（${size}），自动保留最近 7 份。`],
  [/^Save the file, (.+)$/, size => `下载文件（${size}）`],
]

/**
 * Translate a UI label or message into Chinese when active language is `zh`.
 * Always returns the exact input untouched in English mode.
 * @param {string} input
 * @param {AppLang} [lang]
 * @returns {string}
 */
export function t(input, lang) {
  const active = lang ?? currentLang()
  if (active !== 'zh' || typeof input !== 'string' || input === '') return input
  const exact = ZH[input]
  if (exact !== undefined) return exact
  for (const [pattern, format] of ZH_PATTERNS) {
    const match = pattern.exec(input)
    if (match !== null) return format(...match.slice(1).map(part => part ?? ''))
  }
  return input
}
