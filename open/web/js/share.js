import { apiFetch, showToast } from './api.js';
import { t } from './i18n.js';
import { createSigil } from './sigil.js';

export async function renderPublicSharePage(root, token) {
  const wrap = document.createElement('div');
  wrap.className = 'auth-wrap';
  const card = document.createElement('div');
  card.className = 'card auth-card';

  const hero = document.createElement('div');
  hero.className = 'auth-hero';
  hero.appendChild(createSigil(64, 'idle'));
  const h1 = document.createElement('h1');
  h1.textContent = 'Nyx';
  hero.append(h1);
  card.appendChild(hero);

  try {
    const sh = await apiFetch(`/api/v1/share/${encodeURIComponent(token)}`);
    const title = document.createElement('h3');
    title.className = 'card-title';
    title.style.textAlign = 'center';
    title.style.marginBottom = '6px';
    title.textContent = sh.fileName;

    const sizeTxt = document.createElement('div');
    sizeTxt.className = 'muted';
    sizeTxt.style.textAlign = 'center';
    sizeTxt.style.marginBottom = '16px';
    sizeTxt.textContent = `${Math.max(1, Math.round((sh.sizeBytes || 0) / 1024))} KB`;

    const metaDet = document.createElement('details');
    metaDet.style.marginBottom = '14px';
    const metaSum = document.createElement('summary');
    metaSum.className = 'muted';
    metaSum.style.cursor = 'pointer';
    metaSum.textContent = t('dl.manifestTitle');
    const meta = document.createElement('div');
    meta.className = 'digest-box';
    meta.style.marginTop = '6px';
    meta.textContent = `SHA3-512: ${sh.sha3_512}\nKeyID: ${sh.signerKeyId || '-'}`;
    metaDet.append(metaSum, meta);

    let passIn = null;
    if (sh.requiresPasscode) {
      const f = document.createElement('div');
      f.className = 'field';
      const l = document.createElement('label');
      l.textContent = t('drive.sharePass');
      passIn = document.createElement('input');
      passIn.className = 'input';
      passIn.type = 'password';
      f.append(l, passIn);
      card.append(title, sizeTxt, f, metaDet);
    } else {
      card.append(title, sizeTxt, metaDet);
    }

    const btn = document.createElement('button');
    btn.className = 'btn btn-primary';
    btn.style.width = '100%';
    btn.textContent = t('drive.download');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const resp = await apiFetch(`/s/${encodeURIComponent(token)}`, {
          method: 'POST',
          timeoutMs: 300000,
          body: { passcode: passIn ? passIn.value : '' },
          raw: true
        });
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = sh.fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
    card.appendChild(btn);
  } catch (err) {
    const e = document.createElement('div');
    e.className = 'approval-card';
    e.textContent = err.message;
    card.appendChild(e);
  }

  wrap.appendChild(card);
  root.replaceChildren(wrap);
}
