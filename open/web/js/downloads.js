// Native Client Apps Distribution — Clean Cards + Collapsible Post-Quantum Verification Details
import { apiFetch, showToast } from './api.js';
import { t, toggleLang } from './i18n.js';
import { copyText } from './markdown.js';
import { createQrElement } from './qr.js';
import { createSigil } from './sigil.js';

function formatBytes(n) {
  const num = Number(n || 0);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

export class DownloadsView {
  constructor(app) {
    this.app = app;
    this.manifest = null;
    this.root = null;
  }

  async mount(container) {
    this.root = container;
    await this.reload();
    this.render();
  }

  async reload() {
    try {
      this.manifest = await apiFetch('/api/v1/downloads');
    } catch (err) {
      showToast(err.message, true);
    }
  }

  render() {
    if (!this.root) return;
    const wrap = document.createElement('div');
    wrap.className = 'canvas-center';
    wrap.appendChild(renderDownloadStudioContent(this.manifest));
    this.root.replaceChildren(wrap);
  }
}

export async function renderPublicDownloadPage(root, onReturn) {
  let manifest = null;
  try {
    manifest = await apiFetch('/api/v1/downloads');
  } catch (err) {
    showToast(err.message, true);
  }

  const page = document.createElement('div');
  page.style.maxWidth = '820px';
  page.style.margin = '0 auto';
  page.style.padding = '28px 20px 60px';

  const nav = document.createElement('div');
  nav.className = 'row';
  nav.style.justifyContent = 'space-between';
  nav.style.marginBottom = '22px';

  const left = document.createElement('div');
  left.className = 'row';
  left.appendChild(createSigil(34, 'idle'));
  const name = document.createElement('span');
  name.className = 'brand-name';
  name.textContent = 'Nyx';
  left.appendChild(name);

  const right = document.createElement('div');
  right.className = 'row';
  const langBtn = document.createElement('button');
  langBtn.type = 'button';
  langBtn.className = 'btn btn-sm btn-ghost';
  langBtn.textContent = t('action.lang');
  langBtn.addEventListener('click', () => {
    toggleLang();
    renderPublicDownloadPage(root, onReturn);
  });
  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'btn btn-sm btn-primary';
  backBtn.textContent = t('dl.openConsole');
  backBtn.addEventListener('click', () => onReturn());
  right.append(langBtn, backBtn);

  nav.append(left, right);
  page.append(nav, renderDownloadStudioContent(manifest));
  root.replaceChildren(page);
}

export function renderDownloadStudioContent(manifest) {
  const frag = document.createDocumentFragment();
  const origin = window.location.origin;
  const artifacts = (manifest && manifest.artifacts) || [];
  const apk = artifacts.find((a) => a.platform === 'android');

  const card = document.createElement('div');
  card.className = 'card';

  const hero = document.createElement('div');
  hero.className = 'row';
  hero.style.justifyContent = 'space-between';
  hero.style.alignItems = 'center';
  hero.style.gap = '20px';
  hero.style.marginBottom = '16px';

  const heroTxt = document.createElement('div');
  heroTxt.style.flex = '1';
  heroTxt.style.minWidth = '220px';
  const h2 = document.createElement('h3');
  h2.className = 'card-title';
  h2.style.fontSize = '1.15rem';
  h2.style.marginBottom = '6px';
  h2.textContent = t('dl.heroTitle');
  const desc = document.createElement('p');
  desc.className = 'muted';
  desc.style.margin = '0';
  desc.textContent = t('dl.heroDesc');
  heroTxt.append(h2, desc);

  const qrCard = document.createElement('div');
  qrCard.className = 'qr-frame';
  qrCard.style.margin = '0';
  const qrTarget = apk ? `${origin}${apk.url}` : `${origin}/download`;
  try {
    qrCard.appendChild(createQrElement(qrTarget, t('dl.scanQr')));
  } catch {
    // ignore
  }
  const qrCap = document.createElement('div');
  qrCap.className = 'qr-caption';
  qrCap.textContent = apk ? t('dl.scanApk') : t('dl.scanQr');
  qrCard.appendChild(qrCap);

  hero.append(heroTxt, qrCard);
  card.appendChild(hero);

  if (artifacts.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.textContent = t('dl.empty');
    card.appendChild(empty);
  } else {
    for (const art of artifacts) {
      const row = document.createElement('div');
      row.className = 'list-row';
      const info = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = art.label || art.name;
      const meta = document.createElement('div');
      meta.className = 'muted mono';
      meta.textContent = `${art.name} · ${formatBytes(art.sizeBytes)}`;
      info.append(title, meta);

      const acts = document.createElement('div');
      acts.className = 'row';
      const dlLink = document.createElement('a');
      dlLink.className = 'btn btn-sm btn-primary';
      dlLink.href = art.url;
      dlLink.download = art.name;
      dlLink.textContent = t('dl.downloadBtn');
      acts.appendChild(dlLink);

      row.append(info, acts);
      card.appendChild(row);
    }
  }

  if (manifest && manifest.signature) {
    const det = document.createElement('details');
    det.style.marginTop = '14px';
    const sum = document.createElement('summary');
    sum.className = 'muted';
    sum.style.cursor = 'pointer';
    sum.textContent = t('dl.manifestTitle');
    const box = document.createElement('div');
    box.className = 'digest-box';
    box.style.marginTop = '8px';
    box.textContent = `${manifest.algorithm}\nKeyID: ${manifest.signerKeyId}\n${artifacts.map((a) => `${a.name}: ${a.sha3_512}`).join('\n')}`;
    const cp = document.createElement('button');
    cp.type = 'button';
    cp.className = 'btn btn-sm';
    cp.style.marginTop = '8px';
    cp.textContent = t('action.copy');
    cp.addEventListener('click', () => copyText(JSON.stringify(manifest, null, 2)));
    det.append(sum, box, cp);
    card.appendChild(det);
  }

  frag.appendChild(card);
  return frag;
}
