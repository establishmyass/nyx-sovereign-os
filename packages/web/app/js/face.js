/** Nyx's face, with autonomous living micro-moods, runtime-state reactions, and tactile touch responses. */

import { h } from './dom.js'
import { DEFAULT_NYX_AVATAR, renderBotFaceSvg } from './face-drawing.js'

// Living avatar motion keyframes and tactile state classes live in /app/app.css
// so strict CSP (`style-src 'self'`) permits every animation without inline <style>.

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
