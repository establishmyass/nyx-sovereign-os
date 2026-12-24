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

const STYLE = `
:root{color-scheme:dark light;--night:#0c0e14;--card:#151822;--line:#2a2f3f;--text:#eeebe4;--soft:#a3a6b5;--gold:#e8bd6a;--on-gold:#1c1404;--bad:#ff9d8f;--field:#0f1119}
@media (prefers-color-scheme:light){:root{--night:#f4f1ea;--card:#fffdf9;--line:#ddd6c8;--text:#22242d;--soft:#62656f;--gold:#96650f;--on-gold:#fff;--bad:#b3261e;--field:#fff}}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px 16px calc(24px + env(safe-area-inset-bottom));background:var(--night);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:28px 24px}
.face{display:block;width:64px;height:64px;margin-bottom:16px}
h1{font-size:24px;line-height:1.25;margin:0 0 6px;text-wrap:balance}
p{margin:0 0 16px;color:var(--soft)}
a{color:var(--gold)}
.command{font:15px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;color:var(--text)}
label{display:block;font-weight:600;margin:16px 0 6px}
input[type=text],input[type=password]{width:100%;min-height:48px;padding:10px 14px;border:1px solid var(--line);border-radius:12px;background:var(--field);color:var(--text);font:inherit}
input.code{font-size:22px;letter-spacing:.18em;font-variant-numeric:tabular-nums}
:focus-visible{outline:3px solid var(--gold);outline-offset:2px}
button,.button{display:block;width:100%;min-height:48px;margin-top:20px;padding:10px 16px;border:0;border-radius:12px;background:var(--gold);color:var(--on-gold);font:inherit;font-weight:650;text-align:center;text-decoration:none;cursor:pointer}
button[disabled]{opacity:.55;cursor:default}
.quiet{margin-top:10px;background:transparent;color:var(--text);border:1px solid var(--line)}
.hint{font-size:14px;margin:6px 0 0}
.error{color:var(--bad);margin:14px 0 0}
.error:empty{display:none}
.step{color:var(--soft);font-size:14px;margin:0 0 4px}
.qr{width:216px;margin:4px auto 16px;border-radius:12px;overflow:hidden}
.qr svg{display:block;width:100%;height:auto}
.key{font:15px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;user-select:all;color:var(--text)}
.codes{display:grid;grid-template-columns:repeat(auto-fit,minmax(178px,1fr));gap:6px 16px;margin:0 0 4px;padding:14px;border:1px solid var(--line);border-radius:12px;list-style:none;font:15px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
.check{display:flex;gap:10px;align-items:flex-start;font-weight:400}
.check input{width:22px;height:22px;margin:1px 0 0;accent-color:var(--gold)}
[hidden]{display:none!important}
`

const SHARED_SCRIPT = `
const $=id=>document.getElementById(id);
async function send(path,body){
  let res;
  try{res=await fetch('/api/auth/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})}
  catch{throw new Error("Nyx can't be reached. Check your connection and try again.")}
  const data=await res.json().catch(()=>({}));
  if(!res.ok||!data.ok)throw new Error(data.message||'Something went wrong. Please try again.');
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
  document.querySelector('label[for=code]').textContent='Recovery code';
  $('code').inputMode='text';$('code').autocomplete='off';$('code').classList.remove('code');
  $('hint').textContent='Sixteen letters and digits. Each one works once.';
  $('code').focus();
});
onSubmit($('form'),$('error'),async()=>{
  if(!$('password').value||!$('code').value.trim())throw new Error('Enter your password and a code.');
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
function show(id){for(const el of document.querySelectorAll('main > form, main > section'))el.hidden=el.id!==id;const first=$(id).querySelector('input:not([hidden]),h1');if(first)first.focus()}
show(token?'step-password':'no-key');
onSubmit($('step-password'),$('password-error'),async()=>{
  if($('password').value.length<${MIN_PASSWORD_LENGTH})throw new Error('Use at least ${MIN_PASSWORD_LENGTH} characters.');
  if($('password').value!==$('again').value)throw new Error("The two passwords aren't the same.");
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
  try{await navigator.clipboard.writeText(codes.join('\\n'));$('copy').textContent='Copied'}
  catch{const range=document.createRange();range.selectNodeContents($('codes'));getSelection().removeAllRanges();getSelection().addRange(range);$('copy').textContent='Selected. Copy them now'}
});
$('download').addEventListener('click',()=>{
  const link=document.createElement('a');
  link.href='data:text/plain;charset=utf-8,'+encodeURIComponent('Nyx recovery codes. Each works once.\\n\\n'+codes.join('\\n')+'\\n');
  link.download='nyx-recovery-codes.txt';link.click();
});
onSubmit($('step-recovery'),$('recovery-error'),async()=>{
  if(!$('saved').checked)throw new Error('Save the codes first, then tick the box.');
  location.replace('/');
});
`)
}
