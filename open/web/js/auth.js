import { apiFetch, showToast } from './api.js';
import { t, toggleLang } from './i18n.js';
import { copyText } from './markdown.js';
import { createQrElement } from './qr.js';
import { createSigil } from './sigil.js';

const IDB_NAME = 'nyx_pq_device_keys_v1';
const IDB_STORE = 'hmac_keys';

const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n
];
const KECCAK_ROTC = [1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44];
const KECCAK_PILN = [10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1];
const MASK64 = 0xffffffffffffffffn;

function rotl64(x, s) {
  const sb = BigInt(s);
  return ((x << sb) | (x >> (64n - sb))) & MASK64;
}

function keccakF1600(st) {
  const bc = new Array(5);
  for (let r = 0; r < 24; r++) {
    for (let i = 0; i < 5; i++) {
      bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
    }
    for (let i = 0; i < 5; i++) {
      const t = bc[(i + 4) % 5] ^ rotl64(bc[(i + 1) % 5], 1);
      for (let j = 0; j < 25; j += 5) st[j + i] ^= t;
    }
    let t = st[1];
    for (let i = 0; i < 24; i++) {
      const j = KECCAK_PILN[i];
      bc[0] = st[j];
      st[j] = rotl64(t, KECCAK_ROTC[i]);
      t = bc[0];
    }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = st[j + i];
      for (let i = 0; i < 5; i++) {
        st[j + i] ^= ((~bc[(i + 1) % 5]) & MASK64) & bc[(i + 2) % 5];
      }
    }
    st[0] ^= KECCAK_RC[r];
  }
}

/** Pure-JS FIPS-202 SHA3-512 lowercase hex digest (browser WebCrypto lacks SHA-3). */
export function sha3_512Hex(input) {
  const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input ?? ''));
  const rate = 72; // 576 bits
  const st = new Array(25).fill(0n);
  const block = new Uint8Array(rate);
  let off = 0;
  const absorb = (buf) => {
    for (let i = 0; i < rate; i += 8) {
      let lane = 0n;
      for (let b = 0; b < 8; b++) lane |= BigInt(buf[i + b]) << BigInt(b * 8);
      st[i >> 3] ^= lane;
    }
    keccakF1600(st);
  };
  while (off + rate <= bytes.length) {
    absorb(bytes.subarray(off, off + rate));
    off += rate;
  }
  block.fill(0);
  const rem = bytes.length - off;
  for (let i = 0; i < rem; i++) block[i] = bytes[off + i];
  block[rem] ^= 0x06;
  block[rate - 1] ^= 0x80;
  absorb(block);

  let hex = '';
  for (let i = 0; i < 8; i++) {
    let lane = st[i];
    for (let b = 0; b < 8; b++) {
      hex += Number((lane >> BigInt(b * 8)) & 0xffn).toString(16).padStart(2, '0');
    }
  }
  return hex;
}

function hasSubtleCrypto() {
  return typeof window !== 'undefined' && Boolean(window.crypto && window.crypto.subtle && window.indexedDB);
}

function openKeyDB() {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(key, val) {
  const db = await openKeyDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(val, key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

async function idbGet(key) {
  const db = await openKeyDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).get(key);
    req.onsuccess = () => { db.close(); resolve(req.result || null); };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}

export async function clearDeviceApprovalKeys() {
  if (!hasSubtleCrypto()) return;
  try {
    const db = await openKeyDB();
    await new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
    });
  } catch {
    // ignore
  }
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function promptStepUpTOTP(titleText) {
  return new Promise((resolve) => {
    const existing = document.getElementById('nyx-stepup-totp-modal');
    if (existing) existing.remove();
    const backdrop = document.createElement('div');
    backdrop.id = 'nyx-stepup-totp-modal';
    backdrop.className = 'modal-backdrop';
    const card = document.createElement('div');
    card.className = 'modal-card';
    card.style.maxWidth = '380px';

    const hdr = document.createElement('div');
    hdr.className = 'card-header';
    const h = document.createElement('h3');
    h.className = 'card-title';
    h.textContent = titleText || t('auth.stepUpTitle');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-sm';
    closeBtn.textContent = t('action.cancel');
    hdr.append(h, closeBtn);

    const desc = document.createElement('p');
    desc.className = 'muted';
    desc.style.margin = '0 0 14px';
    desc.textContent = t('auth.stepUpDesc');

    const form = document.createElement('form');
    const inp = makeField(form, t('auth.code'), 'text', {
      required: true,
      placeholder: '123456',
      autocomplete: 'one-time-code',
      inputMode: 'numeric'
    });
    const sub = document.createElement('button');
    sub.type = 'submit';
    sub.className = 'btn btn-primary';
    sub.style.width = '100%';
    sub.textContent = t('action.continue');
    form.appendChild(sub);

    const finish = (val) => {
      backdrop.remove();
      resolve(val);
    };
    closeBtn.addEventListener('click', () => finish(''));
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) finish('');
    });
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      finish(inp.value.trim());
    });

    card.append(hdr, desc, form);
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);
    requestAnimationFrame(() => inp.focus());
  });
}

export async function enrollBrowserApprovalKey(force = false, totpCode = '') {
  if (!hasSubtleCrypto()) {
    return { enrolled: false, reason: 'no-subtle' };
  }
  if (!force) {
    const existing = await idbGet('active');
    if (existing && existing.key && existing.deviceId) {
      return { enrolled: true, deviceId: existing.deviceId };
    }
  }
  let code = String(totpCode || '').trim();
  if (!code) {
    code = await promptStepUpTOTP(t('auth.stepUpTitle'));
    if (!code) return { enrolled: false, reason: 'cancelled' };
  }
  const resp = await apiFetch('/api/v1/auth/devices/enroll-approval', {
    method: 'POST',
    body: { code }
  });
  const raw = b64ToBytes(resp.keyB64);
  const cryptoKey = await window.crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign']
  );
  raw.fill(0);
  await idbPut('active', { deviceId: resp.deviceId, key: cryptoKey });
  return { enrolled: true, deviceId: resp.deviceId };
}

export async function signApprovalProof(code, argsSHA3) {
  if (!hasSubtleCrypto()) {
    throw new Error(t('auth.pqDeviceSkipped'));
  }
  let rec = await idbGet('active');
  if (!rec || !rec.key) {
    const enrolled = await enrollBrowserApprovalKey(true);
    if (!enrolled.enrolled) {
      throw new Error(t('auth.stepUpCancelled'));
    }
    rec = await idbGet('active');
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const canonical = `nyx-pq-approval-v1\n${String(code || '').trim().toUpperCase()}\n${argsSHA3 || ''}\n${timestamp}`;
  const data = new TextEncoder().encode(canonical);
  const sigBuf = await window.crypto.subtle.sign('HMAC', rec.key, data);
  return {
    deviceId: rec.deviceId,
    algorithm: 'HMAC-SHA-512',
    timestamp,
    signature: bytesToB64(sigBuf)
  };
}

export function renderAuthScreen(root, status, onAuthenticated, onOpenDownloads) {
  const params = new URLSearchParams(window.location.search);
  const claimToken = params.get('claim') || '';

  const wrap = document.createElement('div');
  wrap.className = 'auth-wrap';

  const topLinks = document.createElement('div');
  topLinks.className = 'auth-top-links';
  const dlLink = document.createElement('button');
  dlLink.type = 'button';
  dlLink.className = 'btn btn-sm btn-ghost';
  dlLink.textContent = t('auth.downloadApps');
  dlLink.addEventListener('click', () => {
    if (onOpenDownloads) onOpenDownloads();
  });
  const langBtn = document.createElement('button');
  langBtn.type = 'button';
  langBtn.className = 'btn btn-sm btn-ghost';
  langBtn.textContent = t('action.lang');
  langBtn.addEventListener('click', () => {
    toggleLang();
    renderAuthScreen(root, status, onAuthenticated, onOpenDownloads);
  });
  topLinks.append(dlLink, langBtn);

  const card = document.createElement('div');
  card.className = 'card auth-card';

  const hero = document.createElement('div');
  hero.className = 'auth-hero';
  hero.appendChild(createSigil(74, status.enrolled ? 'idle' : 'thinking'));
  const h1 = document.createElement('h1');
  h1.textContent = t('auth.title');
  hero.appendChild(h1);

  const body = document.createElement('div');
  card.append(hero, body);
  wrap.append(topLinks, card);
  root.replaceChildren(wrap);

  if (!status.enrolled) {
    if (!claimToken) {
      const h = document.createElement('p');
      h.style.textAlign = 'center';
      h.style.fontWeight = '600';
      h.style.margin = '0 0 6px';
      h.textContent = t('auth.noOwnerTitle');
      const p = document.createElement('p');
      p.className = 'muted';
      p.style.textAlign = 'center';
      p.style.margin = '0';
      p.textContent = t('auth.noOwnerDesc');
      body.append(h, p);
      return;
    }
    renderClaimSetup(body, claimToken, onAuthenticated);
    return;
  }

  renderSignIn(body, onAuthenticated);
}

async function renderClaimSetup(container, claimToken, onAuthenticated) {
  const desc = document.createElement('p');
  desc.className = 'muted';
  desc.style.textAlign = 'center';
  desc.style.margin = '0 0 14px';
  desc.textContent = t('auth.setupDesc');
  container.appendChild(desc);

  let info;
  try {
    info = await apiFetch('/api/v1/auth/claim/inspect', {
      method: 'POST',
      body: { token: claimToken }
    });
  } catch (err) {
    const errEl = document.createElement('div');
    errEl.className = 'approval-card';
    errEl.textContent = err.message;
    container.appendChild(errEl);
    return;
  }

  if (info.otpauthUri) {
    const qrWrap = document.createElement('div');
    qrWrap.style.textAlign = 'center';
    const frame = document.createElement('div');
    frame.className = 'qr-frame';
    try {
      frame.appendChild(createQrElement(info.otpauthUri, t('auth.scanTotp')));
    } catch {
      // fallback
    }
    const cap = document.createElement('div');
    cap.className = 'qr-caption';
    cap.textContent = t('auth.scanTotp');
    frame.appendChild(cap);
    qrWrap.appendChild(frame);
    container.appendChild(qrWrap);
  }

  const secretRow = document.createElement('div');
  secretRow.className = 'row';
  secretRow.style.marginBottom = '14px';
  const secVal = document.createElement('code');
  secVal.className = 'recovery-code';
  secVal.style.flex = '1';
  secVal.textContent = info.secret;
  const copySec = document.createElement('button');
  copySec.type = 'button';
  copySec.className = 'btn btn-sm';
  copySec.textContent = t('action.copy');
  copySec.addEventListener('click', () => copyText(info.secret));
  secretRow.append(secVal, copySec);

  const form = document.createElement('form');
  const pwIn = makeField(form, t('auth.password'), 'password', { minLength: 12, required: true, autocomplete: 'new-password' });
  const codeIn = makeField(form, t('auth.code'), 'text', { required: true, placeholder: '123456' });

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'btn btn-primary';
  submitBtn.style.width = '100%';
  submitBtn.style.marginTop = '4px';
  submitBtn.textContent = t('auth.completeSetup');
  form.appendChild(submitBtn);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    submitBtn.disabled = true;
    try {
      const resp = await apiFetch('/api/v1/auth/claim/complete', {
        method: 'POST',
        body: {
          token: claimToken,
          password: pwIn.value,
          code: codeIn.value.trim(),
          deviceName: defaultDeviceName()
        }
      });
      if (window.history && window.history.replaceState) {
        window.history.replaceState({}, '', '/');
      }
      await tryEnrollPQKey();
      renderRecoveryCodes(container, resp.recoveryCodes || [], onAuthenticated);
    } catch (err) {
      showToast(err.message, true);
      submitBtn.disabled = false;
    }
  });

  container.append(secretRow, form);
}

function renderRecoveryCodes(container, codes, onAuthenticated) {
  container.replaceChildren();
  const h = document.createElement('h3');
  h.className = 'card-title';
  h.style.textAlign = 'center';
  h.textContent = t('auth.recoveryTitle');
  const p = document.createElement('p');
  p.className = 'muted';
  p.style.textAlign = 'center';
  p.textContent = t('auth.recoveryDesc');
  const grid = document.createElement('div');
  grid.className = 'recovery-grid';
  for (const c of codes) {
    const item = document.createElement('div');
    item.className = 'recovery-code';
    item.textContent = c;
    grid.appendChild(item);
  }
  const row = document.createElement('div');
  row.className = 'row';
  const cpBtn = document.createElement('button');
  cpBtn.type = 'button';
  cpBtn.className = 'btn';
  cpBtn.textContent = t('action.copy');
  cpBtn.addEventListener('click', () => copyText(codes.join('\n')));

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn-primary';
  btn.style.flex = '1';
  btn.textContent = t('auth.recoveryContinue');
  btn.addEventListener('click', () => onAuthenticated());
  row.append(cpBtn, btn);
  container.append(h, p, grid, row);
}

function renderSignIn(container, onAuthenticated) {
  const desc = document.createElement('p');
  desc.className = 'muted';
  desc.style.textAlign = 'center';
  desc.style.margin = '-10px 0 18px';
  desc.textContent = t('auth.signinDesc');

  const form = document.createElement('form');
  const pwIn = makeField(form, t('auth.password'), 'password', { required: true, autocomplete: 'current-password' });
  const codeIn = makeField(form, t('auth.code'), 'text', { required: true, placeholder: '123456' });

  const optDet = document.createElement('details');
  optDet.style.marginBottom = '14px';
  const optSum = document.createElement('summary');
  optSum.className = 'muted';
  optSum.style.cursor = 'pointer';
  optSum.textContent = t('auth.deviceOptions');
  const devIn = makeField(optDet, t('auth.deviceName'), 'text', { value: defaultDeviceName() });
  optDet.appendChild(optSum);
  optDet.insertBefore(optSum, optDet.firstChild);
  form.appendChild(optDet);

  const btn = document.createElement('button');
  btn.type = 'submit';
  btn.className = 'btn btn-primary';
  btn.style.width = '100%';
  btn.textContent = t('auth.signin');
  form.appendChild(btn);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    btn.disabled = true;
    try {
      await apiFetch('/api/v1/auth/signin', {
        method: 'POST',
        body: {
          password: pwIn.value,
          code: codeIn.value.trim(),
          deviceName: devIn.value.trim() || defaultDeviceName()
        }
      });
      await tryEnrollPQKey();
      onAuthenticated();
    } catch (err) {
      showToast(err.message, true);
      btn.disabled = false;
    }
  });

  container.append(desc, form);
}

async function tryEnrollPQKey() {
  // High-risk approval keys now use step-up TOTP enrollment on demand (first high-risk approval or Settings -> Security).
  return { enrolled: false };
}

function makeField(parent, labelText, type, attrs = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  const lbl = document.createElement('label');
  lbl.textContent = labelText;
  const input = document.createElement('input');
  input.className = 'input';
  input.type = type;
  Object.entries(attrs).forEach(([k, v]) => {
    if (k === 'value') input.value = v;
    else input[k] = v;
  });
  wrap.append(lbl, input);
  parent.appendChild(wrap);
  return input;
}

function defaultDeviceName() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (typeof window !== 'undefined' && window.nyxAndroid) return 'Nyx Android';
  if (typeof window !== 'undefined' && window.nyxDesktop) return 'Nyx Desktop';
  if (ua.includes('Mac')) return 'Mac Browser';
  if (ua.includes('Windows')) return 'Windows Browser';
  if (ua.includes('Android')) return 'Android Browser';
  if (ua.includes('iPhone')) return 'iPhone Browser';
  return 'Linux Browser';
}
