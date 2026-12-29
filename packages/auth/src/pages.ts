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
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;grid-template-rows:minmax(0,1fr) auto minmax(0,1.4fr);justify-items:center;padding:24px 20px calc(16px + env(safe-area-inset-bottom));background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif}
main{grid-row:2;width:100%;max-width:380px}
main{min-width:0;overflow-wrap:anywhere}
.center{text-align:center}
.pair{display:block;margin:16px auto;width:min(100%,214px);border:10px solid white;background:white}
.codes{white-space:pre-wrap;overflow-wrap:anywhere;user-select:all;line-height:1.7;text-align:center}
.files a{display:block;padding:12px 0;font-weight:600}
.files code{display:block;font-size:13px;overflow-wrap:anywhere}
.files button{margin-top:12px;min-height:44px;font-size:15px;background:var(--raise);color:var(--text)}
.files [role=status]{margin:8px 0 16px;font-size:14px;font-weight:500}
.files [role=status]:empty{display:none}
details{margin:12px auto}
summary{cursor:pointer}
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
@media (max-height:580px){
body{padding:12px 20px calc(12px + env(safe-area-inset-bottom));grid-template-rows:auto auto auto}
.face{width:56px;height:56px;margin-bottom:8px}
h1{font-size:22px}
h1+p{margin-bottom:10px}
label{margin:10px 16px 4px}
input[type=text],input[type=password]{min-height:44px;padding:8px 16px}
button{min-height:44px;margin-top:12px}
.language{margin-top:8px}
}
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
  'Set up the owner account on the server. Sign in there and run': '请登录服务器，运行以下命令设置所有者账号',
  '. It asks for a password and shows a QR code for an authenticator app.': '。它会让你设置密码，并显示用于身份验证器应用的二维码。',
  'Nyx isn\'t set up yet.': 'Nyx 还没有设置。',
  'That password and code don\'t match. A code works only once, so wait for the next one if you just used it.': '密码和验证码不匹配。每个验证码只能用一次，如果刚用过，请等下一个。',
  'Nyx is busy. Please try again in a moment.': 'Nyx 正忙，请稍后再试。',
  'Make Nyx yours': '成为 Nyx 的主人',
  'Check this is your server': '请核对你的服务器域名',
  'Paste the private link from your server terminal. Never share it.': '请粘贴服务器终端里的私密链接。不要转发。',
  'Private link': '私密链接',
  'Continue': '继续',
  'This link belongs to a different server or is incomplete.': '链接不完整或属于另一台服务器。',
  'Use the original HTTPS address from the server.': '请使用服务器给出的原始 HTTPS 地址。',
  'This link is invalid or expired. Run nyx link on the server, or sign in if you already set a password.': '这个链接无效或已过期。请在服务器上运行 nyx link，已设置密码请重新登录。',
  'This link has expired. Run nyx link on the server.': '这个链接已过期。请在服务器上运行 nyx link。',
  'This link is no longer active. Sign in or run nyx link on the server.': '链接已失效。请登录或在服务器上运行 nyx link。',
  'Open the private link again.': '请再次打开私密链接。',
  'Too many tries. Wait a few minutes and run nyx link on the server.': '尝试次数过多。请稍等几分钟，再到服务器运行 nyx link。',
  'Protect your Nyx': '保护你的 Nyx',
  'Choose a password (10 or more characters)': '设置密码（至少 10 个字符）',
  'Repeat your password': '再次输入密码',
  'The passwords do not match.': '两次密码不一致。',
  'Scan with your authenticator app. On the same phone, enter the setup key manually.': '请用身份验证器扫码。在同一部手机上设置时，可手动输入设置密钥。',
  'Show setup key': '显示设置密钥',
  'Create my sign-in': '建立主人身份',
  'Use at least 10 characters.': '密码至少需要 10 个字符。',
  'Use more different characters.': '请增加密码中的不同字符。',
  'That one is easy to guess. A few random words work well.': '这个密码容易猜到。可以使用几个随机的词。',
  "That code doesn't match. Check that your phone sets its clock by itself, then enter the newest code.": '验证码不匹配。请检查手机时间是否自动同步，再输入最新验证码。',
  'Save your recovery codes': '保存恢复码',
  'Keep these somewhere private in case you lose your phone. Each code works once. They will not appear again.': '请妥善保管，以便手机丢失时登录。每个恢复码只能使用一次，仅在此显示。',
  'I saved my codes': '已保存恢复码',
  'Download Nyx': '下载 Nyx',
  'Use this server address in the app': '在应用中填写这个服务器地址',
  'Copy address': '复制地址',
  'Copied': '已复制',
  'Select the address above to copy it.': '请选中上方地址并复制。',
  'Open in the browser': '在浏览器中打开',
  'On iPhone, open Nyx in Safari, tap Share and choose Add to Home Screen.': '在 iPhone 上，用 Safari 打开本站首页，点分享，再选择添加到主屏幕。',
  'No release package is listed here for this platform. Use the web app.': '暂无这个平台的正式发布清单，请直接使用网页版。',
  'Check the APK before installing. Android verifies the app signature during installation.': '请先核对 APK 文件。Android 会在安装时验证应用签名。',
  'Desktop packages have no publisher signature. Check the SHA-256 before installing.': '桌面安装包没有发布者签名。安装前请核对 SHA-256 校验值。',
  'Check a downloaded file': '核对已下载的文件',
  'Checks SHA-256 on this device. The file stays here.': '在这台设备上核对 SHA-256，文件不会上传。',
  'Checking the file…': '正在核对文件…',
  'Matches the release checksum.': '与发布清单中的校验值一致。',
  'Checksum mismatch. Do not install this file.': '校验值不一致，请勿安装这个文件。',
  'Cannot check this file here. Compare SHA-256 manually.': '无法在此核对此文件，请手动比对 SHA-256。',
  'Official release on GitHub': 'GitHub 官方发布页',
  'Other platforms': '其他平台',
}

const SHARED_SCRIPT = `
const $=id=>document.getElementById(id);
const theme=localStorage.getItem('nyx.theme');
if(theme==='dark'||theme==='light')document.documentElement.dataset.theme=theme;
const chosen=localStorage.getItem('nyx.lang')||(/(?:^|; *)nyx_lang=(zh|en)/.exec(document.cookie)||[])[1];
const isZh=chosen?chosen==='zh':navigator.language.toLowerCase().startsWith('zh');
const ZH=${JSON.stringify(CHINESE).replaceAll('<', '\\u003c')};
const t=words=>isZh&&Object.prototype.hasOwnProperty.call(ZH,words)?ZH[words]:words;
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
  try{res=await fetch('/api/auth/'+path,{method:'POST',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',headers:{'content-type':'application/json'},body:JSON.stringify(body)})}
  catch{throw new Error(t("Nyx can't be reached. Check your connection and try again."))}
  const data=await res.json().catch(()=>({}));
  if(!res.ok||!data.ok){
    const message=res.status===429&&path.startsWith('claim/')?'Too many tries. Wait a few minutes and run nyx link on the server.':data.message;
    throw Object.assign(new Error(t(message||'Something went wrong. Please try again.')),{kind:data.error});
  }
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

export function renderPage(title: string, body: string, script: string, mode: 'account' | 'claim' | 'download' = 'account'): AuthPage {
  const readClaim = mode === 'claim'
  const connections = mode === 'download' ? "'none'" : "'self'"
  const nonce = randomBytes(16).toString('base64')
  return {
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<script nonce="${nonce}">${readClaim ? "let firstLink=location.hash.startsWith('#claim=')?location.origin+'/'+location.hash:'';" : ''}if(location.hash)history.replaceState(null,'',location.pathname)</script>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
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
    csp: `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src 'self'${readClaim ? ' data:' : ''}; manifest-src 'self'; connect-src ${connections}; form-action ${connections}; frame-ancestors 'none'; base-uri 'none'`,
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
try{localStorage.setItem('nyx.signedOut',typeof crypto!=='undefined'&&crypto.randomUUID?crypto.randomUUID():String(Date.now()));}catch{}
try{localStorage.removeItem('nyx.mood');}catch{}
try{for(const k of Object.keys(sessionStorage))if(k.startsWith('nyx.'))sessionStorage.removeItem(k);}catch{}
try{indexedDB.deleteDatabase('nyx');}catch{}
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
<p>Set up the owner account on the server. Sign in there and run <span class="command">nyx setup</span>. It asks for a password and shows a QR code for an authenticator app.</p>`, '')
}

/** The link is read and removed in the document head. No request for a code until the installer confirms the origin. */
export function renderClaimPage(): AuthPage {
  return renderPage('Make Nyx yours', `
<section id="confirm">
<h1>Make Nyx yours</h1>
<p>Check this is your server</p>
<p class="center"><b id="server"></b></p>
<form id="open" method="post" autocomplete="off">
  <div id="manual">
    <p>Paste the private link from your server terminal. Never share it.</p>
    <label for="link">Private link</label>
    <input id="link" type="password" autocomplete="off" spellcheck="false">
  </div>
  <p class="error" id="opening" role="alert"></p>
  <button type="submit">Continue</button>
</form>
</section>
<section id="protect" hidden>
<h1>Protect your Nyx</h1>
<form id="owner" method="post">
  <input type="text" name="username" autocomplete="username" value="owner" hidden>
  <label for="password">Choose a password (10 or more characters)</label>
  <input id="password" type="password" autocomplete="new-password" minlength="10" maxlength="512" required>
  <label for="again">Repeat your password</label>
  <input id="again" type="password" autocomplete="new-password" minlength="10" maxlength="512" required>
  <img class="pair" id="pair" alt="">
  <p>Scan with your authenticator app. On the same phone, enter the setup key manually.</p>
  <details><summary>Show setup key</summary><pre id="secret" class="codes"></pre></details>
  <label for="code">Code from your authenticator app</label>
  <input id="code" class="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required>
  <p class="error" id="error" role="alert"></p>
  <button type="submit">Create my sign-in</button>
</form>
</section>
<section id="recovery" hidden>
<h1>Save your recovery codes</h1>
<p>Keep these somewhere private in case you lose your phone. Each code works once. They will not appear again.</p>
<pre class="codes" id="codes"></pre>
<button id="saved" type="button">I saved my codes</button>
</section>`, `
$('server').textContent=location.origin;
$('manual').hidden=!!firstLink;
let token='',draftId='',deadline=0,timer;
function clearSecrets(){
  token=firstLink=draftId='';
  clearTimeout(timer);
  deadline=0;
  for(const id of ['link','password','again','code'])$(id).value='';
  $('pair').removeAttribute('src');
  $('secret').textContent=$('codes').textContent='';
}
function startAgain(message){
  clearSecrets();
  $('protect').hidden=true;
  $('confirm').hidden=$('language').hidden=$('manual').hidden=false;
  $('opening').textContent=message;
  $('link').focus();
}
function checkTime(){
  if(deadline&&Date.now()>=deadline)startAgain(t('This link has expired. Run nyx link on the server.'));
}
document.addEventListener('visibilitychange',checkTime);
addEventListener('pagehide',clearSecrets);
addEventListener('pageshow',event=>{if(event.persisted)location.replace('/')});
onSubmit($('open'),$('opening'),async()=>{
  const link=firstLink||$('link').value.trim();
  const prefix=location.origin+'/#claim=';
  firstLink=$('link').value='';
  $('manual').hidden=false;
  if(!link.startsWith(prefix)||!/^[a-zA-Z0-9_-]{43}$/.test(link.slice(prefix.length)))throw new Error(t('This link belongs to a different server or is incomplete.'));
  token=link.slice(prefix.length);
  let offer;
  try{offer=await send('claim/start',{token})}
  catch(error){clearSecrets();throw error}
  deadline=Date.now()+offer.expiresInMs;
  timer=setTimeout(checkTime,offer.expiresInMs);
  draftId=offer.draftId;
  $('pair').src='data:image/svg+xml,'+encodeURIComponent(offer.qrSvg);
  $('secret').textContent=offer.secret;
  $('confirm').hidden=$('language').hidden=true;
  $('error').textContent='';
  $('protect').hidden=false;
  $('password').focus();
});
onSubmit($('owner'),$('error'),async()=>{
  checkTime();
  if(!draftId)return;
  if($('password').value!==$('again').value)throw new Error(t('The passwords do not match.'));
  let result;
  try{result=await send('claim/finish',{token,draftId,password:$('password').value,code:$('code').value})}
  catch(error){
    if(['invalid_link','expired','already_set_up','too_many_tries'].includes(error.kind))return startAgain(error.message);
    throw error;
  }
  clearSecrets();
  $('confirm').hidden=$('language').hidden=true;
  $('protect').hidden=true;
  $('codes').textContent=result.recoveryCodes.join('\\n');
  $('recovery').hidden=false;
  window.scrollTo(0,0);
});
$('saved').onclick=()=>{clearSecrets();location.replace('/')};
`, 'claim')
}
