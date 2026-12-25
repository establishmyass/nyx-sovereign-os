/**
 * The setup and sign-in pages. Each is one self-contained document that loads nothing from other websites.
 * @module @nyx-os/auth/pages
 */

import { randomBytes } from 'node:crypto'
import { MIN_PASSWORD_LENGTH } from './password.ts'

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
.face.small{width:64px;height:64px;margin-bottom:10px}
h1{font-size:28px;line-height:1.2;letter-spacing:-.02em;margin:0 0 6px;text-align:center;text-wrap:balance}
p{margin:0 0 16px;color:var(--soft)}
h1+p{text-align:center;text-wrap:pretty;margin-bottom:22px}
a{color:inherit;text-underline-offset:.18em}
.command{font:15px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;color:var(--text)}
label{display:block;font-size:14.5px;font-weight:500;color:var(--soft);margin:16px 16px 6px}
input[type=text],input[type=password]{width:100%;min-height:52px;padding:10px 18px;border:0;border-radius:20px;background:var(--group);color:var(--text);font:inherit;outline-offset:0}
input.code{font-size:21px;letter-spacing:.18em;font-variant-numeric:tabular-nums}
:focus-visible{outline:2px solid var(--text);outline-offset:2px}
button,.button{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;margin-top:22px;padding:10px 18px;border:0;border-radius:26px;background:var(--text);color:var(--bg);font:inherit;font-weight:600;text-decoration:none;cursor:pointer;transition:transform .1s}
button:active{transform:scale(.98)}
button[disabled]{opacity:.5;cursor:default}
.quiet{margin-top:10px;background:var(--raise);color:var(--text)}
.quiet+label{margin-top:22px}
.hint{font-size:14px;margin:8px 16px 0;color:var(--faint)}
.error{color:var(--bad);margin:14px 16px 0}
.error:empty{display:none}
.step{color:var(--faint);font-size:14px;margin:0 0 6px;text-align:center}
.qr{width:216px;margin:4px auto 16px;border-radius:20px;overflow:hidden}
.qr svg{display:block;width:100%;height:auto}
.key{font:15px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;user-select:all;color:var(--text)}
.codes{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:6px 16px;margin:0 0 4px;padding:16px 18px;border-radius:20px;background:var(--group);list-style:none;font:15px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
.check{display:flex;gap:12px;align-items:center;color:var(--text);font-size:16px}
.check input{width:22px;height:22px;margin:0;accent-color:var(--text);flex:none}
.language{grid-row:3;align-self:end;width:auto;min-height:40px;margin:16px 0 0;padding:6px 18px;background:none;color:var(--faint);font-size:14px;font-weight:500}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
[hidden]{display:none!important}
`

/** The same page in Chinese. English is the key, so a text without an entry stays English. */
const CHINESE: Readonly<Record<string, string>> = {
  'Sign in to Nyx': '登录 Nyx',
  'Set up Nyx': '设置 Nyx',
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
  'Open your setup link': '打开你的设置链接',
  'Only the owner can set Nyx up. The server prints a link when it starts. Open that link on this device.': '只有主人可以设置 Nyx。服务器启动时会显示一个链接，请在此设备上打开它。',
  "If you can't find it, run": '如果找不到，请在服务器上运行',
  'on the server.': '。',
  'Step 1 of 3': '第 1 步，共 3 步',
  'Step 2 of 3': '第 2 步，共 3 步',
  'Step 3 of 3': '第 3 步，共 3 步',
  'Choose a password': '设置密码',
  'Nyx will know your private life, so pick one that you use nowhere else.': 'Nyx 会了解你的私人生活，请使用一个别处没用过的密码。',
  [`At least ${MIN_PASSWORD_LENGTH} characters. A few random words work well.`]: `至少 ${MIN_PASSWORD_LENGTH} 个字符，几个随机的词就很好。`,
  'The same password again': '再输入一次密码',
  Continue: '继续',
  'Add your authenticator app': '添加身份验证器',
  'Scan this with an app such as Google Authenticator, Aegis or 1Password.': '用 Google Authenticator、Aegis 或 1Password 等应用扫描。',
  'On this phone? Open the app': '就在这部手机上？打开应用',
  'Or type this key into the app:': '或在应用中输入这个密钥：',
  'The six digits it shows': '应用显示的六位数字',
  'Finish setup': '完成设置',
  'Keep these recovery codes': '保存这些恢复码',
  "If you lose your phone, one of these gets you in. Each works once, and you won't see them again.": '手机丢失时，可以用其中一个登录。每个只能用一次，而且不会再次显示。',
  'Copy all': '全部复制',
  'Save as a file': '保存为文件',
  'I have put them somewhere safe': '我已妥善保存',
  'Meet Nyx': '见见 Nyx',
  [`Use at least ${MIN_PASSWORD_LENGTH} characters.`]: `请至少使用 ${MIN_PASSWORD_LENGTH} 个字符。`,
  "The two passwords aren't the same.": '两次输入的密码不一致。',
  Copied: '已复制',
  'Selected. Copy them now': '已选中，请现在复制',
  'Save the codes first, then tick the box.': '请先保存恢复码，再勾选。',
  'Nyx is set up already.': 'Nyx 已经设置好了。',
  'Nyx is set up already. Sign in instead.': 'Nyx 已经设置好了，请直接登录。',
  'Nyx isn\'t set up yet.': 'Nyx 还没有设置。',
  'This took too long. Please reload the page and start again.': '等待时间过长，请刷新页面重新开始。',
  'That code doesn\'t match. Check that your phone sets its clock by itself, then enter the newest code.': '验证码不正确。请确认手机时间为自动设置，然后输入最新的验证码。',
  'This setup link is no longer valid. Get a new one on the server with "nyx auth setup-link".': '这个设置链接已失效。请在服务器上运行 nyx auth setup-link 获取新链接。',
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
  // The rest of the address holds the setup token, which is gone from the bar already.
  location.replace(location.pathname+location.search+(typeof token==='string'&&token?'#token='+encodeURIComponent(token):''));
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

export function renderSetupPage(): AuthPage {
  return renderPage('Set up Nyx', `
<section id="no-key" hidden>
  <h1>Open your setup link</h1>
  <p>Only the owner can set Nyx up. The server prints a link when it starts. Open that link on this device.</p>
  <p>If you can't find it, run <span class="command">nyx auth setup-link</span> on the server.</p>
</section>
<form id="step-password" method="post" hidden novalidate>
  <p class="step">Step 1 of 3</p>
  <h1>Choose a password</h1>
  <p>Nyx will know your private life, so pick one that you use nowhere else.</p>
  <input type="text" name="username" autocomplete="username" value="owner" hidden>
  <label for="password">Password</label>
  <input id="password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
  <p class="hint">At least ${MIN_PASSWORD_LENGTH} characters. A few random words work well.</p>
  <label for="again">The same password again</label>
  <input id="again" type="password" autocomplete="new-password" required>
  <p class="error" id="password-error" role="alert"></p>
  <button type="submit">Continue</button>
</form>
<form id="step-code" method="post" hidden novalidate>
  <p class="step">Step 2 of 3</p>
  <h1>Add your authenticator app</h1>
  <p>Scan this with an app such as Google Authenticator, Aegis or 1Password.</p>
  <div class="qr" id="qr"></div>
  <a class="button quiet" id="open-app" href="#">On this phone? Open the app</a>
  <p class="hint">Or type this key into the app: <span class="key" id="key"></span></p>
  <label for="code">The six digits it shows</label>
  <input id="code" class="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="8" required>
  <p class="error" id="code-error" role="alert"></p>
  <button type="submit">Finish setup</button>
</form>
<form id="step-recovery" method="post" hidden novalidate>
  <p class="step">Step 3 of 3</p>
  <h1>Keep these recovery codes</h1>
  <p>If you lose your phone, one of these gets you in. Each works once, and you won't see them again.</p>
  <ul class="codes" id="codes"></ul>
  <button type="button" class="quiet" id="copy">Copy all</button>
  <button type="button" class="quiet" id="download">Save as a file</button>
  <label class="check"><input type="checkbox" id="saved"> I have put them somewhere safe</label>
  <p class="error" id="recovery-error" role="alert"></p>
  <button type="submit">Meet Nyx</button>
</form>`, `
const token=new URLSearchParams(location.hash.slice(1)).get('token')||'';
history.replaceState(null,'',location.pathname);
let draft,codes=[];
function show(id){for(const el of document.querySelectorAll('main > form, main > section'))el.hidden=el.id!==id;/* Another language loads the page again, and the recovery codes show only once. */$('language').hidden=true;document.querySelector('.face').classList.add('small');const first=$(id).querySelector('input:not([hidden]),h1');if(first)first.focus()}
show(token?'step-password':'no-key');
onSubmit($('step-password'),$('password-error'),async()=>{
  if($('password').value.length<${MIN_PASSWORD_LENGTH})throw new Error(t('Use at least ${MIN_PASSWORD_LENGTH} characters.'));
  if($('password').value!==$('again').value)throw new Error(t("The two passwords aren't the same."));
  draft=await send('setup/start',{token});
  // This is the server's own drawing, made of numbers only.
  $('qr').innerHTML=draft.qrSvg;
  $('open-app').href=draft.uri;
  $('open-app').hidden=!/Android|iPhone|iPad/.test(navigator.userAgent);
  $('key').textContent=draft.secret.replace(/(.{4})(?=.)/g,'$1 ');
  show('step-code');
});
onSubmit($('step-code'),$('code-error'),async()=>{
  let done;
  try{done=await send('setup/finish',{token,draftId:draft.draftId,password:$('password').value,code:$('code').value})}
  catch(problem){$('code').value='';$('code').focus();throw problem}
  codes=done.recoveryCodes;
  $('codes').replaceChildren(...codes.map(code=>{const li=document.createElement('li');li.textContent=code;return li}));
  show('step-recovery');
});
$('copy').addEventListener('click',async()=>{
  try{await navigator.clipboard.writeText(codes.join('\\n'));$('copy').textContent=t('Copied')}
  catch{const range=document.createRange();range.selectNodeContents($('codes'));getSelection().removeAllRanges();getSelection().addRange(range);$('copy').textContent=t('Selected. Copy them now')}
});
$('download').addEventListener('click',()=>{
  const link=document.createElement('a');
  link.href='data:text/plain;charset=utf-8,'+encodeURIComponent('Nyx recovery codes. Each works once.\\n\\n'+codes.join('\\n')+'\\n');
  link.download='nyx-recovery-codes.txt';link.click();
});
onSubmit($('step-recovery'),$('recovery-error'),async()=>{
  if(!$('saved').checked)throw new Error(t('Save the codes first, then tick the box.'));
  location.replace('/what-works?step=you');
});
`)
}
