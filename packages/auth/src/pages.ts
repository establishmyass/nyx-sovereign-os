/**
 * The sign-in page, and the page while there is no owner. Each is one self-contained document that loads nothing from other websites.
 * @module @nyx-os/auth/pages
 */

import { randomBytes } from 'node:crypto'

export interface AuthPage {
  readonly html: string
  readonly csp: string
}

/** The colors and shapes of the app, so that signing in is a part of it. */
const LIGHT = 'color-scheme:light;--bg:#f4f3f0;--group:#fff;--raise:#e9e7e2;--text:#1a1a1d;--soft:#5f5e65;--faint:#6c6b72;--bad:#b3261e'
const STYLE = `
:root{color-scheme:dark;--bg:#121214;--group:#1d1d20;--raise:#2a2a2e;--text:#f4f3f1;--soft:#a5a4ab;--faint:#8b8a92;--bad:#ff9686}
@media (prefers-color-scheme:light){:root:not([data-theme=dark]){${LIGHT}}}
:root[data-theme=light]{${LIGHT}}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;grid-template-rows:minmax(0,1fr) auto minmax(0,1.4fr);justify-items:center;padding:24px 20px calc(16px + env(safe-area-inset-bottom));background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif}
main{grid-row:2;width:100%;max-width:380px}
.face{display:block;width:112px;height:112px;margin:0 auto 18px}
h1{font-size:28px;line-height:1.2;letter-spacing:-.02em;margin:0 0 6px;text-align:center;text-wrap:balance}
p{margin:0 0 16px;color:var(--soft)}
h1+p{text-align:center;text-wrap:pretty;margin-bottom:22px}
a{color:inherit;text-underline-offset:.18em}
.command{font:15px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;color:var(--text)}
label{display:block;font-size:14.5px;font-weight:500;color:var(--soft);margin:16px 16px 6px}
input[type=text],input[type=password]{width:100%;min-height:52px;padding:10px 18px;border:0;border-radius:20px;background:var(--group);color:var(--text);font:inherit;outline-offset:0}
input.code{font-size:21px;letter-spacing:.18em;font-variant-numeric:tabular-nums}
:focus-visible{outline:2px solid var(--text);outline-offset:2px}
button{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;margin-top:22px;padding:10px 18px;border:0;border-radius:26px;background:var(--text);color:var(--bg);font:inherit;font-weight:600;cursor:pointer;transition:transform .1s}
button:active{transform:scale(.98)}
button[disabled]{opacity:.5;cursor:default}
.hint{font-size:14px;margin:8px 16px 0;color:var(--faint)}
.error{color:var(--bad);margin:14px 16px 0}
.error:empty{display:none}
.language{grid-row:3;align-self:end;width:auto;min-height:40px;margin:16px 0 0;padding:6px 18px;background:none;color:var(--faint);font-size:14px;font-weight:500}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
[hidden]{display:none!important}
`

/** The same page in Chinese. English is the key, so a text without an entry stays English. */
const CHINESE: Readonly<Record<string, string>> = {
  'Sign in to Nyx': '登录 Nyx',
  'Welcome back': '欢迎回来',
  'Sign in to talk with Nyx on this device.': '登录后即可在此设备上和 Nyx 对话。',
  Password: '密码',
  'Code from your authenticator app': '身份验证器中的验证码',
  'Six digits.': '六位数字。',
  'Use a recovery code instead': '改用恢复码',
  'Recovery code': '恢复码',
  'Sixteen letters and digits. Each one works once.': '十六位字母和数字，每个只能用一次。',
  'Sign in': '登录',
  'Enter your password and a code.': '请输入密码和验证码。',
  "Nyx can't be reached. Check your connection and try again.": '无法连接 Nyx。请检查网络后再试。',
  'Something went wrong. Please try again.': '出错了，请再试一次。',
  'Nyx has no owner yet': 'Nyx 还没有主人',
  'The owner is set up on the computer where she runs. Sign in there and run': '主人需要在运行她的那台电脑上设置。请登录那台电脑并运行',
  '. It asks for a password and shows a QR code for an authenticator app.': '。它会让你设置密码，并显示用于身份验证器应用的二维码。',
  'Nyx isn\'t set up yet.': 'Nyx 还没有设置。',
  'That password and code don\'t match. A code works only once, so wait for the next one if you just used it.': '密码和验证码不匹配。每个验证码只能用一次，如果刚用过，请等下一个。',
  'Nyx is busy. Please try again in a moment.': 'Nyx 正忙，请稍后再试。',
}

const SHARED_SCRIPT = `
const $=id=>document.getElementById(id);
const theme=localStorage.getItem('nyx.theme');
if(theme==='dark'||theme==='light')document.documentElement.dataset.theme=theme;
const chosen=localStorage.getItem('nyx.lang')||(/(?:^|; *)nyx_lang=(zh|en)/.exec(document.cookie)||[])[1];
const isZh=chosen?chosen==='zh':navigator.language.toLowerCase().startsWith('zh');
const ZH=${JSON.stringify(CHINESE).replaceAll('<', '\\u003c')};
const t=words=>isZh&&Object.hasOwn(ZH,words)?ZH[words]:words;
if(isZh){
  document.documentElement.lang='zh-CN';
  document.title=t(document.title);
  const walk=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
  while(walk.nextNode()){const node=walk.currentNode,words=node.data.trim();if(words!=='')node.data=node.data.replace(words,()=>t(words))}
}
$('language').textContent=isZh?'English':'中文';
$('language').addEventListener('click',()=>{
  const next=isZh?'en':'zh';
  localStorage.setItem('nyx.lang',next);
  document.cookie='nyx_lang='+next+'; Path=/; Max-Age=31536000; SameSite=Lax';
  location.reload();
});
async function send(path,body){
  let res;
  try{res=await fetch('/api/auth/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})}
  catch{throw new Error(t("Nyx can't be reached. Check your connection and try again."))}
  const data=await res.json().catch(()=>({}));
  if(!res.ok||!data.ok)throw new Error(t(data.message||'Something went wrong. Please try again.'));
  return data;
}
function onSubmit(form,error,run){
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    const button=form.querySelector('button[type=submit]');
    if(button.disabled)return;
    button.disabled=true;error.textContent='';
    try{await run()}catch(problem){error.textContent=problem.message}
    button.disabled=false;
  });
}
`

function renderPage(title: string, body: string, script: string): AuthPage {
  const nonce = randomBytes(16).toString('base64')
  return {
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${title}</title>
<link rel="icon" href="/icon.svg">
<link rel="manifest" href="/manifest.webmanifest">
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
<img class="face" src="/icon.svg" alt="">
${body}
</main>
<button type="button" class="language" id="language">中文</button>
<script nonce="${nonce}">${SHARED_SCRIPT}${script}</script>
</body>
</html>`,
    csp: `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src 'self'; manifest-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  }
}

export function renderSignInPage(): AuthPage {
  return renderPage('Sign in to Nyx', `
<h1>Welcome back</h1>
<p>Sign in to talk with Nyx on this device.</p>
<form id="form" method="post" novalidate>
  <input type="text" name="username" autocomplete="username" value="owner" hidden>
  <label for="password">Password</label>
  <input id="password" type="password" autocomplete="current-password" required autofocus>
  <label for="code">Code from your authenticator app</label>
  <input id="code" class="code" type="text" inputmode="numeric" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="24" required>
  <p class="hint" id="hint">Six digits. <a href="#" id="recovery">Use a recovery code instead</a></p>
  <p class="error" id="error" role="alert"></p>
  <button type="submit">Sign in</button>
</form>`, `
// Nobody is signed in on this device, so it keeps no chats. The app does this too, unless it was closed when the device was removed.
indexedDB.deleteDatabase('nyx');
$('recovery').addEventListener('click',event=>{
  event.preventDefault();
  document.querySelector('label[for=code]').textContent=t('Recovery code');
  $('code').inputMode='text';$('code').autocomplete='off';$('code').classList.remove('code');
  $('hint').textContent=t('Sixteen letters and digits. Each one works once.');
  $('code').focus();
});
onSubmit($('form'),$('error'),async()=>{
  if(!$('password').value||!$('code').value.trim())throw new Error(t('Enter your password and a code.'));
  try{await send('sign-in',{password:$('password').value,code:$('code').value})}
  catch(problem){$('code').value='';$('code').focus();throw problem}
  const next=new URLSearchParams(location.search).get('next')||'/';
  // Only a path on this server, never another website.
  location.replace(/^\\/(?![\\/\\\\])[\\w\\-./]*$/.test(next)?next:'/');
});
`)
}

/** Nobody can sign in yet, and nobody becomes the owner from here. */
export function renderNoOwnerPage(): AuthPage {
  return renderPage('Nyx', `
<h1>Nyx has no owner yet</h1>
<p>The owner is set up on the computer where she runs. Sign in there and run <span class="command">nyx setup</span>. It asks for a password and shows a QR code for an authenticator app.</p>`, '')
}
