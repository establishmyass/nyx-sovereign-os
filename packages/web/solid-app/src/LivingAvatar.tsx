import { createEffect, createSignal, onCleanup } from 'solid-js'
import { DEFAULT_NYX_AVATAR, renderBotFaceSvg } from '../../app/js/face-drawing.js'

export type RuntimeAvatarState = 'idle' | 'thinking' | 'working' | 'attention' | 'done'

export interface AvatarSpec {
  readonly shape?: string
  readonly color?: string
  readonly expression?: string
  readonly accessory?: string
  readonly customImage?: string
}

interface LivingAvatarProps {
  readonly state: () => RuntimeAvatarState
  readonly look?: () => AvatarSpec | undefined
  readonly size?: number
}

/**
 * Autonomous living avatar host reusing Nyx's canonical filmic analog SVG renderer
 * (`packages/web/app/js/face-drawing.js`) with zero text bubbles or manual mode switches.
 */
export function LivingAvatar(props: LivingAvatarProps) {
  const [overrideExpr, setOverrideExpr] = createSignal<string | undefined>(undefined)
  const [fxClass, setFxClass] = createSignal('')
  let hostRef: HTMLSpanElement | undefined
  let reactionTimer: ReturnType<typeof setTimeout> | undefined
  let pressTimer: ReturnType<typeof setTimeout> | undefined
  let comboResetTimer: ReturnType<typeof setTimeout> | undefined
  let lastClickTime = 0
  let comboCount = 0
  let isLongPressing = false
  let lastInteractAt = Date.now()

  onCleanup(() => {
    if (reactionTimer !== undefined) clearTimeout(reactionTimer)
    if (pressTimer !== undefined) clearTimeout(pressTimer)
    if (comboResetTimer !== undefined) clearTimeout(comboResetTimer)
  })

  const triggerReaction = (fx: string, expr: string | undefined, durationMs = 740) => {
    lastInteractAt = Date.now()
    if (reactionTimer !== undefined) clearTimeout(reactionTimer)
    setFxClass(fx)
    setOverrideExpr(expr)
    reactionTimer = setTimeout(() => {
      setFxClass('')
      setOverrideExpr(undefined)
    }, durationMs)
  }

  // Autonomous ambient micro-moods when idle, adapting to local time of day.
  createEffect(
    () => props.state(),
    (currentState) => {
      let beatTimer: ReturnType<typeof setTimeout> | undefined
      const scheduleBeat = () => {
        beatTimer = setTimeout(() => {
          const idleMs = Date.now() - lastInteractAt
          if (currentState === 'idle' && !isLongPressing && idleMs > 6000) {
            const hour = new Date().getHours()
            const isLateNight = hour >= 23 || hour < 6
            if (isLateNight && idleMs > 18000 && Math.random() < 0.55) {
              triggerReaction('fx-ambient-sleep', 'sleepy', 4200)
            } else {
              const beats = [
                { fx: 'fx-ambient-think', expr: 'curious', ms: 2400 },
                { fx: '', expr: 'happy', ms: 2000 },
                { fx: '', expr: 'wink', ms: 1400 },
                { fx: '', expr: 'shy', ms: 2200 },
              ] as const
              const pick = beats[Math.floor(Math.random() * beats.length)]
              if (pick) triggerReaction(pick.fx, pick.expr, pick.ms)
            }
          }
          scheduleBeat()
        }, 8500 + Math.random() * 9000)
      }
      scheduleBeat()
      return () => {
        if (beatTimer !== undefined) clearTimeout(beatTimer)
      }
    },
  )

  // Render SVG directly from face-drawing.js without inline <style> injection.
  createEffect(
    () => ({
      state: props.state(),
      look: props.look?.() ?? DEFAULT_NYX_AVATAR,
      override: overrideExpr(),
      size: props.size ?? 88,
    }),
    ({ state, look, override, size }) => {
      if (!hostRef) return
      const stateExpr = override
        ?? (state === 'thinking' ? 'curious'
          : state === 'working' ? 'focused'
            : state === 'done' ? 'happy'
              : state === 'attention' ? 'surprised'
                : undefined)
      const spec = stateExpr ? { ...look, expression: stateExpr } : look
      hostRef.innerHTML = renderBotFaceSvg(spec, size, state)
    },
  )

  const onPointerDown = () => {
    lastInteractAt = Date.now()
    isLongPressing = false
    pressTimer = setTimeout(() => {
      isLongPressing = true
      if (reactionTimer !== undefined) clearTimeout(reactionTimer)
      setFxClass('fx-press')
      setOverrideExpr('happy')
    }, 200)
  }

  const endPress = (inside: boolean) => {
    if (pressTimer !== undefined) clearTimeout(pressTimer)
    if (isLongPressing) {
      isLongPressing = false
      triggerReaction('fx-squish', 'excited', 700)
      return
    }
    if (!inside) return
    const now = Date.now()
    if (now - lastClickTime < 260) {
      lastClickTime = 0
      comboCount = 0
      triggerReaction('fx-jump', 'excited', 840)
      return
    }
    lastClickTime = now
    comboCount += 1
    if (comboResetTimer !== undefined) clearTimeout(comboResetTimer)
    comboResetTimer = setTimeout(() => { comboCount = 0 }, 1600)
    if (comboCount >= 5) {
      comboCount = 0
      triggerReaction('fx-dizzy', 'dizzy', 1100)
    } else if (comboCount >= 3) {
      triggerReaction('fx-squish', 'shy', 820)
    } else if (comboCount === 2) {
      triggerReaction('fx-squish', 'wink', 700)
    } else {
      triggerReaction('fx-squish', 'happy', 680)
    }
  }

  const onPointerMove = (event: PointerEvent) => {
    if (!hostRef) return
    const rect = hostRef.getBoundingClientRect()
    const gaze = hostRef.querySelector('.nyx-eyes-gaze')
    if (gaze instanceof SVGElement && rect.width > 0) {
      const dx = Math.max(-1, Math.min(1, (event.clientX - (rect.left + rect.width / 2)) / (rect.width * 0.75)))
      const dy = Math.max(-1, Math.min(1, (event.clientY - (rect.top + rect.height / 2)) / (rect.height * 0.75)))
      gaze.style.transform = `translate(${(dx * 4.2).toFixed(2)}px, ${(dy * 3.0).toFixed(2)}px)`
    }
  }

  const onPointerLeave = () => {
    if (isLongPressing) endPress(false)
    if (pressTimer !== undefined) clearTimeout(pressTimer)
    const gaze = hostRef?.querySelector('.nyx-eyes-gaze')
    if (gaze instanceof SVGElement) gaze.style.transform = ''
  }

  return (
    <span
      ref={(el) => { hostRef = el }}
      class={`face interactive nyx-solid-face ${fxClass()}`.trim()}
      data-state={props.state()}
      aria-hidden="true"
      onPointerDown={onPointerDown}
      onPointerUp={() => endPress(true)}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
    />
  )
}
