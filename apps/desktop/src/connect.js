import { connectionProblem } from './connect-words.js'

const form = document.querySelector('form')
const address = document.querySelector('input')
const button = form.querySelector('button')
const problem = document.querySelector('#problem')

const { server } = await nyxDesktop.settings()
const reason = new URLSearchParams(location.search).get('problem')
address.value = server.replace(/^https:\/\//, '')
const language = document.querySelector('.language')
let zh = navigator.language.toLowerCase().startsWith('zh')
try { zh = (localStorage.getItem('nyx.connectLanguage') ?? (zh ? 'zh' : 'en')) === 'zh' } catch { /* system preference */ }
let message = reason ?? ''
const labels = [
  ['h1', '连接你的服务器'],
  ['#guide', '输入下载页上的公开地址。核对域名后，再使用首次登录的私密链接。'],
  ['label', '服务器地址'],
  ['form button', '连接'],
  ['.hint span', '服务器在本机运行？请输入'],
].map(([selector, value]) => {
  const element = document.querySelector(selector)
  return { element, en: element.textContent, zh: value }
})
function render() {
  document.documentElement.lang = zh ? 'zh-CN' : 'en'
  language.lang = zh ? 'en' : 'zh-CN'
  language.textContent = zh ? 'English' : '中文'
  for (const label of labels) label.element.textContent = zh ? label.zh : label.en
  problem.textContent = connectionProblem(message, zh)
}
language.addEventListener('click', () => {
  zh = !zh
  try { localStorage.setItem('nyx.connectLanguage', zh ? 'zh' : 'en') } catch { /* for this window */ }
  render()
})
render()

// A first sign-in link belongs only in the matching server's protected form. Never pass it through IPC.
address.addEventListener('paste', event => {
  const pasted = event.clipboardData?.getData('text/plain') ?? ''
  const fragment = pasted.indexOf('#claim=')
  if (fragment < 0) return
  event.preventDefault()
  address.value = pasted.slice(0, fragment)
  message = 'Only the public address was kept. Check the domain before using your private link on the next screen.'
  render()
})

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (button.disabled) return
  button.disabled = true
  message = ''
  render()
  try {
    // On success the app opens Nyx, and this page is gone.
    message = await nyxDesktop.connect(address.value)
  } catch (error) {
    message = error instanceof Error ? error.message : 'Could not connect to that server.'
  } finally {
    render()
    button.disabled = false
  }
})
button.disabled = false
