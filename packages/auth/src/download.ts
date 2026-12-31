/** Public, read-only and self-contained. Only names from the project's release workflow can become download links. */
import { lstatSync, readFileSync } from 'node:fs'
import { renderPage, type AuthPage } from './pages.ts'

const REPO = 'https://github.com/establishmyass/nyx-sovereign-os/releases'
const PREVIEW_VERSIONS = new Map([['5.0-dev-testing', '5.0.0'], ['5.1-dev-testing', '5.1.0']])
const STABLE_TAG = /^v\d+\.\d+\.\d+$/
const FILE = /^([a-f0-9]{64})  (nyx-android\.apk|nyx-desktop-\d+\.\d+\.\d+-(windows-x64-setup\.exe|windows-x64\.zip|linux-amd64\.(?:deb|AppImage)|mac-(?:intel|apple-silicon)\.dmg))$/
type Platform = 'Android' | 'Windows' | 'Linux' | 'macOS' | 'iOS' | 'Web'

function platform(agent: string): Platform {
  if (/iPhone|iPad|iPod|Macintosh.*Mobile/i.test(agent)) return 'iOS'
  if (/Android/i.test(agent)) return 'Android'
  if (/Windows/i.test(agent)) return 'Windows'
  if (/Mac OS X/i.test(agent)) return 'macOS'
  return /Linux/i.test(agent) ? 'Linux' : 'Web'
}

/** An optional, bounded local snapshot of GitHub's release SHA256SUMS.txt. Visiting this page never calls GitHub. */
function listing(file?: string): string[] {
  if (!file) return []
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > 8192) return []
    return readFileSync(file, 'utf8').split(/\r?\n/)
  } catch { return [] }
}

export function downloadPage(agent: string, file?: string, expectedVersion?: string): AuthPage {
  const here = platform(agent)
  const [tag = '', ...lines] = listing(file)
  // GitHub testing tags and the version embedded in client filenames must match exactly.
  const version = STABLE_TAG.test(tag) ? tag.slice(1) : PREVIEW_VERSIONS.get(tag)
  const groups = new Map<Platform, string[]>()
  const seen = new Set<string>()
  if (version !== undefined && (expectedVersion === undefined || version === expectedVersion)) for (const line of lines) {
    const match = FILE.exec(line)
    if (!match) continue
    const [, sha, name = '', suffix = ''] = match
    if (suffix !== '' && !name.startsWith(`nyx-desktop-${version}-`)) continue
    // Ambiguous checksum lists must never present a download as verified.
    if (seen.has(name)) {
      groups.clear()
      break
    }
    seen.add(name)
    const target = suffix === '' ? 'Android' : suffix.startsWith('windows') ? 'Windows' : suffix.startsWith('linux') ? 'Linux' : 'macOS'
    const link = `<div data-checksum="${sha}"><a rel="noreferrer noopener" href="${REPO}/download/${tag}/${name}">${name}</a><code>SHA-256 ${sha}</code>
<button type="button" hidden>Check a downloaded file</button><input type="file" hidden>
<p class="hint">Checks SHA-256 on this device. The file stays here.</p><p role="status"></p></div>`
    groups.set(target, [...groups.get(target) ?? [], link])
  }
  const section = (target: Platform, files: string[]) => `<section class="files"><h2>${target} · ${tag}</h2>
<p>${target === 'Android' ? 'Check the APK before installing. Android verifies the app signature during installation.' : 'Desktop packages have no publisher signature. Check the SHA-256 before installing.'}</p>
${files.join('')}</section>`
  const own = groups.get(here)
  const others = [...groups].filter(([name]) => name !== here).map(([name, files]) => section(name, files)).join('')
  return renderPage('Download Nyx', `
<h1>Download Nyx</h1>
<p>Use this server address in the app</p>
<p class="center"><b id="server"></b></p>
<button type="button" id="copy">Copy address</button>
<p class="center files"><a href="/">Open in the browser</a></p>
${here === 'iOS' ? '<p>On iPhone, open Nyx in Safari, tap Share and choose Add to Home Screen.</p>' : own ? section(here, own) : '<p>No release package is listed here for this platform. Use the web app.</p>'}
${others ? `<details><summary>Other platforms</summary>${others}</details>` : ''}
${groups.size ? `<p><a href="${REPO}/download/${tag}/SHA256SUMS.txt" target="_blank" rel="noreferrer noopener">SHA256SUMS.txt</a></p>` : ''}
<p><a href="${REPO}${groups.size ? '/tag/' + tag : ''}" target="_blank" rel="noreferrer noopener">Official release on GitHub</a></p>`, `
$('server').textContent=location.origin;
// Compare only with the digest next to the selected asset. No upload, telemetry or storage.
for (const row of document.querySelectorAll('[data-checksum]')) {
  const button=row.querySelector('button'), input=row.querySelector('input'), status=row.querySelector('[role=status]');
  const name=row.querySelector('a').textContent;
  const hint=row.querySelector('.hint');
  if (!window.crypto?.subtle || !window.Blob?.prototype.arrayBuffer) {hint.hidden=true;continue}
  button.hidden=false;
  button.setAttribute('aria-label',t('Check a downloaded file')+' · '+name);
  const clear=()=>{status.textContent='';status.className='';input.value=''};
  window.addEventListener('pageshow',clear);
  button.onclick=()=>{clear();input.click()};
  input.onchange=async()=>{
    const file=input.files[0];
    clear();
    if(!file || button.disabled)return;
    for (const other of document.querySelectorAll('[data-checksum] button'))other.disabled=true;
    status.textContent=t('Checking the file…');
    try {
      // WebCrypto needs the whole buffer. Keep the manual digest for larger installers.
      if(file.size===0 || file.size>256*1024*1024)throw new Error();
      const bytes=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
      const actual=Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
      if(actual===row.dataset.checksum)status.textContent=t('Matches the release checksum.')+' '+name;
      else {status.className='error';status.textContent=t('Checksum mismatch. Do not install this file.')}
    }catch{
      status.className='error';status.textContent=t('Cannot check this file here. Compare SHA-256 manually.');
    }finally{
      for (const other of document.querySelectorAll('[data-checksum] button'))other.disabled=false;
      status.scrollIntoView({block:'nearest'});
    }
  };
}
$('copy').onclick=async()=>{
  try{await navigator.clipboard.writeText(location.origin);$('copy').textContent=t('Copied')}
  catch{$('copy').textContent=t('Select the address above to copy it.')}
};
`, 'download')
}
