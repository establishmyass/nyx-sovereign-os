// Nyx Appearance & Theme Studio — Customize Nyx's living sphere shape, quiet old-film colorways,
// accessory or photo, Light/Dark/Auto theme, synced UI accent hue, and global text scale.

import { apiFetch, showToast } from './api.js';
import { clientStore } from './client-store.js';
import { t } from './i18n.js';
import { createOrb, createPortrait, getLook, setLook } from './orb.js';
import { COLORS, EXTRAS, SHAPES } from './orb-drawing.js';

export function applyThemePreferences({ theme, size, accent }) {
  const doc = document.documentElement;
  if (theme === 'dark' || theme === 'light') {
    doc.dataset.theme = theme;
    try { localStorage.setItem('nyx.theme', theme); } catch {}
  } else if (theme === 'auto') {
    delete doc.dataset.theme;
    try { localStorage.removeItem('nyx.theme'); } catch {}
  }
  if (size === 'small' || size === 'large' || size === 'huge') {
    doc.dataset.size = size;
    try { localStorage.setItem('nyx.size', size); } catch {}
  } else if (size === 'normal') {
    delete doc.dataset.size;
    try { localStorage.removeItem('nyx.size'); } catch {}
  }
  if (accent && Object.prototype.hasOwnProperty.call(COLORS, accent)) {
    doc.dataset.accent = accent;
    try { localStorage.setItem('nyx.accent', accent); } catch {}
  }
  const curTheme = doc.dataset.theme || 'auto';
  const isLight = curTheme === 'light' || (curTheme === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', isLight ? '#f4f3f0' : '#121214');
}

const cachedPrompts = {
  customPrompt: null,
  codingPrompt: null,
  securityPrompt: null
};

export function updateCachedPrompts(p) {
  if (!p || typeof p !== 'object') return;
  if (typeof p.customPrompt === 'string') cachedPrompts.customPrompt = p.customPrompt;
  if (typeof p.codingPrompt === 'string') cachedPrompts.codingPrompt = p.codingPrompt;
  if (typeof p.securityPrompt === 'string') cachedPrompts.securityPrompt = p.securityPrompt;
}

export function hydratePreferencesFromServer(prefs) {
  if (!prefs || typeof prefs !== 'object') return;
  updateCachedPrompts(prefs);
  if (prefs.look && typeof prefs.look === 'object') {
    setLook(prefs.look, true);
  }
  const accent = prefs.syncAccent && prefs.look && prefs.look.color ? prefs.look.color : (prefs.accent || 'amber');
  applyThemePreferences({
    theme: prefs.theme || 'auto',
    size: prefs.size || 'normal',
    accent
  });
  try {
    localStorage.setItem('nyx.syncAccent', prefs.syncAccent === false ? '0' : '1');
  } catch {}
}

export function openAppearanceModal(onUpdated) {
  const existing = document.getElementById('nyx-appearance-modal');
  if (existing) existing.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'nyx-appearance-modal';
  backdrop.className = 'modal-backdrop';
  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) backdrop.remove();
  });

  const card = document.createElement('div');
  card.className = 'card modal-card appearance-modal';

  const hdr = document.createElement('div');
  hdr.className = 'card-header';
  const title = document.createElement('h3');
  title.className = 'card-title';
  title.textContent = t('look.title');
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-sm';
  closeBtn.textContent = t('action.close');
  closeBtn.addEventListener('click', () => backdrop.remove());
  hdr.append(title, closeBtn);

  const inner = document.createElement('div');
  renderAppearanceInline(inner, onUpdated);

  card.append(hdr, inner);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);
}

export function renderAppearanceInline(container, onUpdated) {
  const draft = {
    look: getLook(),
    theme: document.documentElement.dataset.theme || 'auto',
    size: document.documentElement.dataset.size || 'normal',
    accent: document.documentElement.dataset.accent || 'amber',
    syncAccent: (function () {
      try { return localStorage.getItem('nyx.syncAccent') !== '0'; } catch { return true; }
    })()
  };

  const previewStage = document.createElement('div');
  previewStage.className = 'appearance-stage';
  const previewWrap = document.createElement('div');
  const previewHint = document.createElement('div');
  previewHint.className = 'muted';
  previewHint.textContent = t('look.touchHint');
  previewStage.append(previewWrap, previewHint);

  const body = document.createElement('div');
  body.className = 'appearance-sections';

  const persistLive = async () => {
    if (draft.syncAccent && draft.look.color) {
      draft.accent = draft.look.color;
    }
    setLook(draft.look, true);
    applyThemePreferences({ theme: draft.theme, size: draft.size, accent: draft.accent });
    try { localStorage.setItem('nyx.syncAccent', draft.syncAccent ? '1' : '0'); } catch {}
    if (typeof onUpdated === 'function') onUpdated();
    try {
      const payload = {
        nyxName: 'Nyx',
        theme: draft.theme,
        size: draft.size,
        accent: draft.accent,
        syncAccent: draft.syncAccent,
        look: draft.look
      };
      if (cachedPrompts.customPrompt !== null) payload.customPrompt = cachedPrompts.customPrompt;
      if (cachedPrompts.codingPrompt !== null) payload.codingPrompt = cachedPrompts.codingPrompt;
      if (cachedPrompts.securityPrompt !== null) payload.securityPrompt = cachedPrompts.securityPrompt;
      const saved = await apiFetch('/api/v1/preferences', {
        method: 'POST',
        body: payload
      });
      if (saved) clientStore.set('preferences', saved);
    } catch {
      // keep local preference even if offline
    }
  };

  const renderInner = () => {
    previewWrap.replaceChildren(createOrb(144, 'idle', draft.look));
    body.replaceChildren();

    // 1. Theme & Text Scale
    const themeSec = document.createElement('div');
    themeSec.className = 'look-section';
    const thLbl = document.createElement('div');
    thLbl.className = 'look-label';
    thLbl.textContent = t('look.themeMode');
    const thRow = document.createElement('div');
    thRow.className = 'seg-row';
    for (const [id, key] of [['auto', 'look.themeAuto'], ['dark', 'look.themeDark'], ['light', 'look.themeLight']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `seg-btn${draft.theme === id ? ' active' : ''}`;
      b.textContent = t(key);
      b.addEventListener('click', () => {
        draft.theme = id;
        renderInner();
        persistLive();
      });
      thRow.appendChild(b);
    }
    themeSec.append(thLbl, thRow);

    const szLbl = document.createElement('div');
    szLbl.className = 'look-label';
    szLbl.style.marginTop = '12px';
    szLbl.textContent = t('look.textSize');
    const szRow = document.createElement('div');
    szRow.className = 'seg-row';
    for (const [id, key] of [['small', 'look.sizeSmall'], ['normal', 'look.sizeNormal'], ['large', 'look.sizeLarge'], ['huge', 'look.sizeHuge']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `seg-btn${draft.size === id ? ' active' : ''}`;
      b.textContent = t(key);
      b.addEventListener('click', () => {
        draft.size = id;
        renderInner();
        persistLive();
      });
      szRow.appendChild(b);
    }
    themeSec.append(szLbl, szRow);
    body.appendChild(themeSec);

    // 2. Quiet Old-Film Colorways (Moons)
    const colorSec = document.createElement('div');
    colorSec.className = 'look-section';
    const cHead = document.createElement('div');
    cHead.className = 'row';
    cHead.style.justifyContent = 'space-between';
    const cLbl = document.createElement('div');
    cLbl.className = 'look-label';
    cLbl.textContent = t('look.colorway');
    const syncLbl = document.createElement('label');
    syncLbl.className = 'muted row';
    syncLbl.style.cursor = 'pointer';
    const syncChk = document.createElement('input');
    syncChk.type = 'checkbox';
    syncChk.checked = draft.syncAccent;
    syncChk.addEventListener('change', () => {
      draft.syncAccent = syncChk.checked;
      persistLive();
    });
    const syncTxt = document.createElement('span');
    syncTxt.textContent = t('look.syncAccent');
    syncLbl.append(syncChk, syncTxt);
    cHead.append(cLbl, syncLbl);

    const moons = document.createElement('div');
    moons.className = 'moons-grid';
    for (const [id, col] of Object.entries(COLORS)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `moon-btn${draft.look.color === id && !draft.look.customImage ? ' active' : ''}`;
      btn.title = col.name;
      const swatch = document.createElement('span');
      swatch.className = 'moon-swatch';
      swatch.style.background = col.moon;
      const nm = document.createElement('span');
      nm.className = 'moon-name';
      nm.textContent = col.name;
      btn.append(swatch, nm);
      btn.addEventListener('click', () => {
        draft.look = { ...draft.look, color: id, customImage: '' };
        if (draft.syncAccent) draft.accent = id;
        renderInner();
        persistLive();
      });
      moons.appendChild(btn);
    }
    colorSec.append(cHead, moons);
    body.appendChild(colorSec);

    // 3. Hand-Drawn Organic Shapes
    const shapeSec = document.createElement('div');
    shapeSec.className = 'look-section';
    const sLbl = document.createElement('div');
    sLbl.className = 'look-label';
    sLbl.textContent = t('look.shape');
    const shapesGrid = document.createElement('div');
    shapesGrid.className = 'faces-grid';
    for (const [id, sh] of Object.entries(SHAPES)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `shape-choice${draft.look.shape === id && !draft.look.customImage ? ' active' : ''}`;
      btn.title = sh.name;
      btn.appendChild(createPortrait({ ...draft.look, shape: id, accessory: 'none', customImage: '' }));
      const cap = document.createElement('span');
      cap.textContent = sh.name;
      btn.appendChild(cap);
      btn.addEventListener('click', () => {
        draft.look = { ...draft.look, shape: id, customImage: '' };
        renderInner();
        persistLive();
      });
      shapesGrid.appendChild(btn);
    }
    shapeSec.append(sLbl, shapesGrid);
    body.appendChild(shapeSec);

    // 4. Accessories & Optional Custom Photo
    const accSec = document.createElement('div');
    accSec.className = 'look-section';
    const aLbl = document.createElement('div');
    aLbl.className = 'look-label';
    aLbl.textContent = t('look.accessory');
    const accGrid = document.createElement('div');
    accGrid.className = 'faces-grid';
    for (const [id, name] of Object.entries(EXTRAS)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `shape-choice${draft.look.accessory === id && !draft.look.customImage ? ' active' : ''}`;
      btn.title = name;
      btn.appendChild(createPortrait({ ...draft.look, accessory: id, customImage: '' }));
      const cap = document.createElement('span');
      cap.textContent = name;
      btn.appendChild(cap);
      btn.addEventListener('click', () => {
        draft.look = { ...draft.look, accessory: id, customImage: '' };
        renderInner();
        persistLive();
      });
      accGrid.appendChild(btn);
    }

    const photoRow = document.createElement('div');
    photoRow.className = 'row';
    photoRow.style.marginTop = '10px';
    const fileIn = document.createElement('input');
    fileIn.type = 'file';
    fileIn.accept = 'image/*';
    fileIn.hidden = true;
    fileIn.addEventListener('change', async () => {
      const f = fileIn.files && fileIn.files[0];
      if (!f) return;
      try {
        const bmp = await createImageBitmap(f);
        const side = Math.min(bmp.width, bmp.height);
        const canvas = document.createElement('canvas');
        canvas.width = 256;
        canvas.height = 256;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 256, 256);
        draft.look = { ...draft.look, customImage: canvas.toDataURL('image/jpeg', 0.82) };
        renderInner();
        persistLive();
      } catch {
        showToast(t('look.photoErr'), true);
      }
    });
    const photoBtn = document.createElement('button');
    photoBtn.type = 'button';
    photoBtn.className = 'btn btn-sm';
    photoBtn.textContent = t('look.usePhoto');
    photoBtn.addEventListener('click', () => fileIn.click());
    photoRow.append(photoBtn, fileIn);
    if (draft.look.customImage) {
      const clearImg = document.createElement('button');
      clearImg.type = 'button';
      clearImg.className = 'btn btn-sm';
      clearImg.textContent = t('look.resetOrb');
      clearImg.addEventListener('click', () => {
        draft.look = { ...draft.look, customImage: '' };
        renderInner();
        persistLive();
      });
      photoRow.appendChild(clearImg);
    }

    accSec.append(aLbl, accGrid, photoRow);
    body.appendChild(accSec);
  };

  renderInner();
  container.replaceChildren(previewStage, body);
}
