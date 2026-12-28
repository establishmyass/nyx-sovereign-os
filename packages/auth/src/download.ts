/** Public, read-only and self-contained. Only names from the project's release workflow can become download links. */
import { lstatSync, readFileSync } from 'node:fs'
import { renderPage, type AuthPage } from './pages.ts'

const REPO = 'https://github.com/establishmyass/nyx-sovereign-os/releases'
const VERSION = /^v\d+\.\d+\.\d+$/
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
  const [version = '', ...lines] = listing(file)
  const groups = new Map<Platform, string[]>()
  const seen = new Set<string>()
  if (VERSION.test(version) && (expectedVersion === undefined || version === `v${expectedVersion}`)) for (const line of lines) {
    const match = FILE.exec(line)
    if (!match) continue
    const [, sha, name = '', suffix = ''] = match
    if (suffix !== '' && !name.startsWith(`nyx-desktop-${version.slice(1)}-`)) continue
    // Ambiguous checksum lists must never present a download as verified.
    if (seen.has(name)) {
      groups.clear()
      break
    }
    seen.add(name)
    const target = suffix === '' ? 'Android' : suffix.startsWith('windows') ? 'Windows' : suffix.startsWith('linux') ? 'Linux' : 'macOS'
    const link = `<a rel="noreferrer noopener" href="${REPO}/download/${version}/${name}">${name}</a><code>SHA-256 ${sha}</code>`
    groups.set(target, [...groups.get(target) ?? [], link])
  }
  const section = (target: Platform, files: string[]) => `<section class="files"><h2>${target} · ${version}</h2>
<p>${target === 'Android' ? 'Android APK signed for release. Check the SHA-256 before installing.' : 'Desktop packages have no publisher signature. Check the SHA-256 before installing.'}</p>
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
${groups.size ? `<p><a href="${REPO}/download/${version}/SHA256SUMS.txt" target="_blank" rel="noreferrer noopener">SHA256SUMS.txt</a></p>` : ''}
<p><a href="${REPO}${groups.size ? '/tag/' + version : ''}" target="_blank" rel="noreferrer noopener">Official release on GitHub</a></p>`, `
$('server').textContent=location.origin;
$('copy').onclick=async()=>{
  try{await navigator.clipboard.writeText(location.origin);$('copy').textContent=t('Copied')}
  catch{$('copy').textContent=t('Select the address above to copy it.')}
};
`)
}
