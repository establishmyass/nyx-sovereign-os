// Nyx's living interactive orb: follows your gaze, blinks, breathes, remembers her mood,
// and reacts to pokes, double-tap jumps, triple-tap blushes, long-press squishes, and gentle pats!

import { DEFAULT_LOOK, drawOrbMarkup } from './orb-drawing.js';
import { expressionFor, feel, feelingAt, Hands, idleBeat, LONG_PRESS } from './orb-mood.js';

const MOVES = ['fx-press', 'fx-squish', 'fx-jump', 'fx-dizzy', 'fx-pet'];
const looksMap = new WeakMap();
const momentsMap = new WeakMap();

let currentLook = loadSavedLook();

function isStill() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

export function loadSavedLook() {
  try {
    const raw = localStorage.getItem('nyx.look');
    if (raw) return { ...DEFAULT_LOOK, ...JSON.parse(raw) };
  } catch {
    // ignore
  }
  return { ...DEFAULT_LOOK };
}

export function getLook() {
  return { ...currentLook };
}

export function setLook(nextLook, persist = true) {
  currentLook = { ...DEFAULT_LOOK, ...(nextLook || {}) };
  if (persist) {
    try {
      localStorage.setItem('nyx.look', JSON.stringify(currentLook));
    } catch {
      // ignore
    }
  }
  for (const el of document.querySelectorAll('.face[data-hers="1"]')) {
    drawEl(el);
  }
}

function savedMood() {
  try {
    const raw = localStorage.getItem('nyx.mood');
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

export function getCurrentFeeling() {
  return feelingAt(savedMood(), Date.now());
}

function cheer(delta) {
  try {
    localStorage.setItem('nyx.mood', JSON.stringify(feel(savedMood(), delta, Date.now())));
  } catch {
    // ignore
  }
}

function drawEl(el) {
  const state = el.dataset.end || el.dataset.state || 'idle';
  const mom = momentsMap.get(el);
  const expr = (mom && mom.expression) || expressionFor(state, new Date().getHours(), getCurrentFeeling());
  el.dataset.expression = expr;
  const look = looksMap.get(el) || currentLook;
  el.innerHTML = drawOrbMarkup(look, 100, expr, state);
}

function showFor(el, expression, ms, move) {
  const prev = momentsMap.get(el);
  if (prev && prev.end) clearTimeout(prev.end);
  el.classList.remove(...MOVES);
  const end = ms === undefined ? undefined : setTimeout(() => calmDown(el), ms);
  momentsMap.set(el, { expression, end });
  drawEl(el);
  if (move) el.classList.add(move);
}

function calmDown(el) {
  const prev = momentsMap.get(el);
  if (prev && prev.end) clearTimeout(prev.end);
  momentsMap.delete(el);
  el.classList.remove(...MOVES);
  delete el.dataset.end;
  drawEl(el);
}

const SIGNS = {
  heart: '<path d="M10 17 C3 12 2 8 4 5.5 C6 3 9 4 10 7 C11 4 14 3 16 5.5 C18 8 17 12 10 17 Z" fill="#b0697a" stroke="#24151c" stroke-width="1.6"/>',
  spark: '<path d="M10 2 L12 8 L18 10 L12 12 L10 18 L8 12 L2 10 L8 8 Z" fill="#d0a068" stroke="#2b2624" stroke-width="1.4"/>'
};

function throwSign(el, sign) {
  if (isStill() || !SIGNS[sign]) return;
  const mark = document.createElement('span');
  mark.className = 'face-sign';
  mark.innerHTML = `<svg viewBox="0 0 20 20">${SIGNS[sign]}</svg>`;
  mark.style.left = `${38 + Math.random() * 24}%`;
  mark.style.setProperty('--tx', `${(Math.random() * 28 - 14).toFixed(0)}px`);
  el.appendChild(mark);
  setTimeout(() => mark.remove(), 820);
}

const FEELS = {
  poke: ['wink', 680, 'fx-squish', '', 0],
  jump: ['excited', 860, 'fx-jump', 'spark', 0.2],
  blush: ['shy', 1000, 'fx-squish', 'heart', 0.1],
  dizzy: ['dizzy', 1500, 'fx-dizzy', '', -0.2],
  hold: ['surprised', undefined, 'fx-press', '', 0],
  'let-go': ['excited', 720, 'fx-squish', 'spark', 0],
  pat: ['happy', 1100, 'fx-pet', 'heart', 0.4]
};

function bringToLife(el) {
  el.classList.add('interactive');
  const hands = new Hands();
  let pressTimer;
  let touchedAt = 0;

  const react = (what) => {
    const felt = what ? FEELS[what] : undefined;
    if (!felt) return;
    const [expr, ms, move, sign, change] = felt;
    touchedAt = Date.now();
    el.dataset.felt = what;
    showFor(el, expr, ms, move);
    if (sign) throwSign(el, sign);
    if (change) cheer(change);
  };

  const isInside = (ev) => {
    const b = el.getBoundingClientRect();
    return ev.clientX >= b.left && ev.clientX <= b.right && ev.clientY >= b.top && ev.clientY <= b.bottom;
  };
  const leave = () => {
    clearTimeout(pressTimer);
    react(hands.leave());
  };

  el.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    hands.down(ev.clientX, ev.clientY);
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => react(hands.hold()), LONG_PRESS);
  });
  el.addEventListener('pointermove', (ev) => {
    if (!isInside(ev)) {
      leave();
      return;
    }
    if (hands.move(ev.clientX, ev.clientY, el.clientWidth || 96, ev.timeStamp) === 'pat') {
      clearTimeout(pressTimer);
      react('pat');
    }
  });
  el.addEventListener('pointerup', (ev) => {
    clearTimeout(pressTimer);
    react(hands.up(ev.timeStamp));
  });
  el.addEventListener('pointerleave', leave);
  el.addEventListener('pointercancel', leave);
  el.addEventListener('contextmenu', (ev) => ev.preventDefault());

  const scheduleIdleBeat = () => setTimeout(() => {
    if (!el.isConnected) return;
    if ((el.dataset.state || 'idle') === 'idle' && !momentsMap.get(el) && Date.now() - touchedAt > 5000 && !isStill()) {
      showFor(el, idleBeat(new Date().getHours(), getCurrentFeeling(), Math.random()), 1500 + Math.random() * 1200);
    }
    scheduleIdleBeat();
  }, 8000 + Math.random() * 9000);
  scheduleIdleBeat();
}

// Whole-page gentle eye-tracking gaze
if (typeof document !== 'undefined') {
  let seen;
  let scheduled = false;
  let awayTimer;
  const applyGaze = () => {
    scheduled = false;
    for (const el of document.querySelectorAll('.face.interactive, .face[data-mood="1"]')) {
      const box = el.getBoundingClientRect();
      const dx = seen ? seen.clientX - box.left - box.width / 2 : 0;
      const dy = seen ? seen.clientY - box.top - box.height / 2 : 0;
      const far = Math.max(90, Math.hypot(dx, dy));
      el.style.setProperty('--look-x', `${((dx / far) * 5).toFixed(2)}px`);
      el.style.setProperty('--look-y', `${((dy / far) * 3.6).toFixed(2)}px`);
    }
  };
  const watch = (ev) => {
    seen = isStill() ? undefined : ev;
    clearTimeout(awayTimer);
    if (ev && ev.pointerType !== 'mouse') {
      awayTimer = setTimeout(() => watch(undefined), 1200);
    }
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(applyGaze);
    }
  };
  document.addEventListener('pointermove', (ev) => { if (ev.pointerType !== 'touch') watch(ev); }, { passive: true });
  document.addEventListener('pointerdown', watch, { passive: true });
  document.documentElement.addEventListener('pointerleave', () => watch(undefined));
}

export function createPortrait(customLook) {
  const el = document.createElement('span');
  el.className = 'face';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = drawOrbMarkup(customLook, 100, 'attentive', 'idle');
  return el;
}

export function createOrb(size = 48, state = 'idle', customLook = undefined) {
  const el = document.createElement('span');
  el.className = 'face';
  el.dataset.state = state || 'idle';
  if (size >= 30) {
    el.dataset.mood = '1';
  }
  if (customLook === undefined) {
    el.dataset.hers = '1';
  } else {
    looksMap.set(el, customLook);
  }
  el.style.setProperty('--size', `${size}px`);
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', 'Nyx');
  drawEl(el);
  if (size >= 64) bringToLife(el);
  return el;
}

export function setOrbState(el, state) {
  if (!el) return;
  const next = state || 'idle';
  if (el.dataset.state === next) return;
  el.dataset.state = next;
  if (!momentsMap.get(el)) drawEl(el);
}

export function pulseOrbDone(ok = true) {
  cheer(ok ? 0.45 : -0.7);
  for (const el of document.querySelectorAll('.face[data-mood="1"]')) {
    el.dataset.end = ok ? 'done' : 'failed';
    showFor(el, ok ? 'happy' : 'worried', ok ? 2400 : 3200);
  }
}
