/** Nyx's face, with autonomous living micro-moods, runtime-state reactions, and tactile touch responses. */

import { h } from './dom.js'
import { DEFAULT_NYX_AVATAR, renderBotFaceSvg } from './face-drawing.js'

const FACE_MOTION_CSS = `
.face.interactive { cursor: grab; user-select: none; touch-action: none; }
.face.interactive:active { cursor: grabbing; }
.face .nyx-head-grp { transform-origin: 50px 78px; animation: nyx-mochi-breathe 3.8s ease-in-out infinite; transition: transform .18s ease-out; }
.face[data-state=thinking] .nyx-head-grp { animation: nyx-mochi-think 2s ease-in-out infinite; }
.face[data-state=working] .nyx-head-grp { animation: nyx-mochi-work 1.2s ease-in-out infinite; }
.face.fx-press .nyx-head-grp { animation: none !important; transform: scale(1.22, .76) translateY(7px) !important; }
.face.fx-squish .nyx-head-grp { animation: nyx-mochi-squish .58s cubic-bezier(.34, 1.56, .64, 1) !important; }
.face.fx-jump .nyx-head-grp { animation: nyx-mochi-jump .78s cubic-bezier(.28, .84, .42, 1) !important; }
.face.fx-dizzy .nyx-head-grp { animation: nyx-mochi-dizzy .72s ease-in-out !important; }
.face.fx-pet .nyx-head-grp { animation: nyx-mochi-pet .52s ease-in-out infinite !important; }
.face.fx-ambient-think .nyx-head-grp { animation: nyx-mochi-think 2.2s ease-in-out infinite; }
.face.fx-ambient-sleep .nyx-head-grp { animation: nyx-mochi-sleep 4.6s ease-in-out infinite; }
.face .nyx-eyes-blink { transform-origin: 50px 52px; animation: nyx-blink 4.5s ease-in-out infinite; }
.face .nyx-eyes-gaze { transition: transform .18s ease-out; }
.face .nyx-ahoge-wiggle { transform-origin: 50px 22px; animation: nyx-wiggle 2.5s ease-in-out infinite; }
.face .nyx-float-acc { transform-origin: 50px 18px; animation: nyx-float 3s ease-in-out infinite; }
.faces .face .nyx-head-grp, .faces .face .nyx-eyes-blink, .faces .face .nyx-ahoge-wiggle, .faces .face .nyx-float-acc { animation: none !important; }
.nyx-pop-fx { position: absolute; pointer-events: none; font-size: .95rem; font-weight: 700; text-shadow: 0 2px 6px rgba(0, 0, 0, .5); animation: nyx-pop-up .8s ease-out forwards; }
@keyframes nyx-mochi-breathe { 0%, 100% { transform: scale(1.02, .98) rotate(-1.1deg); } 45% { transform: scale(.97, 1.035) translateY(-2.8px) rotate(1.4deg); } 75% { transform: scale(1.025, .975) translateY(.5px) rotate(-.5deg); } }
@keyframes nyx-mochi-think { 0%, 100% { transform: scale(1, 1) rotate(-5deg); } 50% { transform: scale(.955, 1.045) translateY(-3.5px) rotate(5.5deg); } }
@keyframes nyx-mochi-sleep { 0%, 100% { transform: scale(1.06, .93) translateY(2px) rotate(-2deg); } 50% { transform: scale(1.01, .98) translateY(0) rotate(1deg); } }
@keyframes nyx-mochi-work { 0%, 100% { transform: scale(1.03, .97) rotate(3deg) translateX(2px); } 50% { transform: scale(.97, 1.03) rotate(5deg) translateY(-3px) translateX(4px); } }
@keyframes nyx-mochi-squish { 0% { transform: scale(1, 1); } 22% { transform: scale(1.24, .76) translateY(6px); } 54% { transform: scale(.87, 1.15) translateY(-9px); } 78% { transform: scale(1.06, .95) translateY(1px); } 100% { transform: scale(1, 1); } }
@keyframes nyx-mochi-jump { 0% { transform: scale(1.16, .82) translateY(5px); } 32% { transform: scale(.88, 1.14) translateY(-24px) rotate(-14deg); } 58% { transform: scale(.94, 1.08) translateY(-18px) rotate(12deg); } 82% { transform: scale(1.18, .84) translateY(4px) rotate(0deg); } 100% { transform: scale(1, 1) translateY(0); } }
@keyframes nyx-mochi-dizzy { 0%, 100% { transform: rotate(0deg) scale(1, 1); } 20% { transform: rotate(-14deg) scale(1.08, .92); } 45% { transform: rotate(15deg) scale(.94, 1.06); } 70% { transform: rotate(-9deg) scale(1.05, .95); } 88% { transform: rotate(6deg) scale(.98, 1.02); } }
@keyframes nyx-mochi-pet { 0%, 100% { transform: scale(1.09, .91) rotate(-3deg); } 50% { transform: scale(1.05, .95) rotate(3.5deg); } }
@keyframes nyx-blink { 0%, 44%, 48%, 92%, 96%, 100% { transform: scaleY(1); } 46%, 94% { transform: scaleY(.08); } }
@keyframes nyx-wiggle { 0%, 100% { transform: rotate(-5deg); } 50% { transform: rotate(7deg); } }
@keyframes nyx-float { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-3px); } }
@keyframes nyx-pop-up { 0% { opacity: 0; transform: translate(0, 0) scale(.45) rotate(-10deg); } 24% { opacity: 1; transform: translate(var(--tx), -18px) scale(1.16) rotate(6deg); } 100% { opacity: 0; transform: translate(var(--tx), -48px) scale(.85) rotate(14deg); } }
`

function ensureFaceStyles() {
  if (typeof document === 'undefined' || document.getElementById('nyx-face-motion')) return
  const style = document.createElement('style')
  style.id = 'nyx-face-motion'
  style.textContent = FACE_MOTION_CSS
  document.head.appendChild(style)
}

/** @type {any} */
let look = DEFAULT_NYX_AVATAR
let name = 'Nyx'

export const herName = () => name
export const herLook = () => look

/** @param {any} avatar @param {string} [agentName] */
export function setLook(avatar, agentName) {
  look = avatar ?? look
  name = agentName || name
  for (const el of document.querySelectorAll('.face[data-hers]')) draw(/** @type {HTMLElement} */ (el), look)
}

/** The looks of the faces that aren't hers. @type {WeakMap<HTMLElement, any>} */
const looks = new WeakMap()

/** @param {HTMLElement} el @param {any} avatar @param {string} [overrideExpr] */
function draw(el, avatar, overrideExpr) {
  const state = el.dataset.state ?? 'idle'
  const stateExpr = overrideExpr
    ?? (state === 'thinking' ? 'curious'
      : state === 'working' ? 'focused'
        : state === 'done' ? 'happy'
          : state === 'attention' ? 'surprised'
            : undefined)
  const spec = stateExpr ? { ...avatar, expression: stateExpr } : avatar
  el.innerHTML = renderBotFaceSvg(spec, 100, state)
}

/** @param {HTMLElement} el @param {string} char @param {string} color */
function spawnMark(el, char, color) {
  const fx = document.createElement('span')
  fx.className = 'nyx-pop-fx'
  fx.textContent = char
  fx.style.left = `${46 + (Math.random() * 28 - 14)}%`
  fx.style.top = `${18 + (Math.random() * 14 - 7)}%`
  fx.style.color = color
  fx.style.setProperty('--tx', `${(Math.random() * 28 - 14).toFixed(0)}px`)
  el.appendChild(fx)
  setTimeout(() => fx.remove(), 820)
}

/** Wire tactile non-verbal reactions and autonomous ambient micro-moods on hero faces. */
/** @param {HTMLElement} el */
function attachLivingBehavior(el) {
  el.classList.add('interactive')
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reactionTimer = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let pressTimer = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let comboResetTimer = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let rubResetTimer = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let idleBeatTimer = null
  let comboCount = 0
  let isLongPressing = false
  let lastClickTime = 0
  let lastInteractAt = Date.now()
  /** @type {number | null} */
  let lastRubX = null
  let rubDir = 0
  let rubFlips = 0
  let isPetting = false

  const baseLook = () => looks.get(el) ?? look
  const FX_ALL = ['fx-press', 'fx-squish', 'fx-jump', 'fx-dizzy', 'fx-pet', 'fx-ambient-think', 'fx-ambient-sleep']

  /** @param {string} fxClass @param {string | undefined} tempExpr @param {string} mark @param {number} [duration] */
  const react = (fxClass, tempExpr, mark, duration = 740) => {
    lastInteractAt = Date.now()
    if (reactionTimer) clearTimeout(reactionTimer)
    el.classList.remove(...FX_ALL)
    draw(el, baseLook(), tempExpr)
    if (fxClass) el.classList.add(fxClass)
    if (mark) spawnMark(el, mark, mark === '♡' ? '#d47a92' : '#f2994a')
    reactionTimer = setTimeout(() => {
      el.classList.remove(...FX_ALL)
      draw(el, baseLook())
    }, duration)
  }

  // Autonomous ambient life: subtly shifts mood/posture when idle, adapting to time of day.
  const scheduleAmbientBeat = () => {
    const delay = 8500 + Math.random() * 9000
    idleBeatTimer = setTimeout(() => {
      if (!el.isConnected) return
      const idleMs = Date.now() - lastInteractAt
      const isIdleState = (el.dataset.state ?? 'idle') === 'idle'
      if (isIdleState && !isLongPressing && !isPetting && idleMs > 6000) {
        const hour = new Date().getHours()
        const isLateNight = hour >= 23 || hour < 6
        if (isLateNight && idleMs > 18000 && Math.random() < 0.55) {
          el.classList.remove(...FX_ALL)
          el.classList.add('fx-ambient-sleep')
          draw(el, baseLook(), 'sleepy')
          reactionTimer = setTimeout(() => {
            if (!el.isConnected || isLongPressing) return
            el.classList.remove(...FX_ALL)
            draw(el, baseLook())
          }, 4200)
        } else {
          const beats = [
            { fx: 'fx-ambient-think', expr: 'curious', ms: 2400 },
            { fx: '', expr: 'happy', ms: 2000 },
            { fx: '', expr: 'wink', ms: 1400 },
            { fx: '', expr: 'shy', ms: 2200 },
          ]
          const pick = beats[Math.floor(Math.random() * beats.length)]
          if (pick) {
            el.classList.remove(...FX_ALL)
            if (pick.fx) el.classList.add(pick.fx)
            draw(el, baseLook(), pick.expr)
            reactionTimer = setTimeout(() => {
              if (!el.isConnected || isLongPressing) return
              el.classList.remove(...FX_ALL)
              draw(el, baseLook())
            }, pick.ms)
          }
        }
      }
      scheduleAmbientBeat()
    }, delay)
  }
  scheduleAmbientBeat()

  el.addEventListener('pointerdown', () => {
    lastInteractAt = Date.now()
    isLongPressing = false
    pressTimer = setTimeout(() => {
      isLongPressing = true
      if (reactionTimer) clearTimeout(reactionTimer)
      el.classList.remove(...FX_ALL)
      draw(el, baseLook(), 'happy')
      el.classList.add('fx-press')
      spawnMark(el, '♡', '#d47a92')
    }, 200)
  })

  /** @param {boolean} inside */
  const endPress = (inside) => {
    if (pressTimer) clearTimeout(pressTimer)
    if (isLongPressing) {
      isLongPressing = false
      react('fx-squish', 'excited', '✦', 700)
      return
    }
    if (!inside) return

    const now = Date.now()
    if (now - lastClickTime < 260) {
      lastClickTime = 0
      comboCount = 0
      react('fx-jump', 'excited', '★', 840)
      return
    }
    lastClickTime = now

    comboCount += 1
    if (comboResetTimer) clearTimeout(comboResetTimer)
    comboResetTimer = setTimeout(() => { comboCount = 0 }, 1600)

    if (comboCount >= 5) {
      comboCount = 0
      react('fx-dizzy', 'dizzy', '！', 1100)
    } else if (comboCount >= 3) {
      react('fx-squish', 'shy', '♡', 820)
    } else if (comboCount === 2) {
      react('fx-squish', 'wink', '♪', 700)
    } else {
      react('fx-squish', 'happy', '✦', 680)
    }
  }

  el.addEventListener('pointerup', () => endPress(true))
  el.addEventListener('pointerleave', () => {
    if (isLongPressing) endPress(false)
    if (pressTimer) clearTimeout(pressTimer)
    const gaze = el.querySelector('.nyx-eyes-gaze')
    if (gaze instanceof SVGElement) gaze.style.transform = ''
  })

  el.addEventListener('pointermove', (event) => {
    const r = el.getBoundingClientRect()
    const gaze = el.querySelector('.nyx-eyes-gaze')
    if (gaze instanceof SVGElement && r.width > 0) {
      const dx = Math.max(-1, Math.min(1, (event.clientX - (r.left + r.width / 2)) / (r.width * 0.75)))
      const dy = Math.max(-1, Math.min(1, (event.clientY - (r.top + r.height / 2)) / (r.height * 0.75)))
      gaze.style.transform = `translate(${(dx * 4.2).toFixed(2)}px, ${(dy * 3.0).toFixed(2)}px)`
    }
    if (isLongPressing) return
    if (lastRubX !== null) {
      const dx = event.clientX - lastRubX
      if (Math.abs(dx) > 6) {
        const dir = dx > 0 ? 1 : -1
        if (rubDir !== 0 && dir !== rubDir) {
          rubFlips += 1
          if (rubFlips >= 3 && !isPetting) {
            isPetting = true
            react('fx-pet', 'happy', '♡', 980)
            setTimeout(() => { isPetting = false; rubFlips = 0 }, 1050)
          }
        }
        rubDir = dir
        if (rubResetTimer) clearTimeout(rubResetTimer)
        rubResetTimer = setTimeout(() => { rubFlips = 0; rubDir = 0 }, 480)
      }
    }
    lastRubX = event.clientX
  })

  void idleBeatTimer
}

/** @param {number} size @param {any} [avatar] another look than hers, for the pickers */
export function face(size, avatar) {
  ensureFaceStyles()
  const el = h('span.face', { 'aria-hidden': 'true', data: { state: 'idle', ...(avatar === undefined ? { hers: '1' } : {}) } })
  el.style.setProperty('--size', `${size / 16}rem`)
  if (avatar !== undefined) looks.set(el, avatar)
  draw(el, avatar ?? look)
  if (size >= 80) attachLivingBehavior(el)
  return el
}

/** @param {HTMLElement} el @param {'idle' | 'thinking' | 'working' | 'attention'} state */
export function setMood(el, state) {
  if (el.dataset.state === state) return
  el.dataset.state = state
  draw(el, looks.get(el) ?? look)
}
