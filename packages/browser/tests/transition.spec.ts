import { setTimeout as pause } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { isTransition, observe } from '../src/transition.ts'

describe('short, passive page transitions', () => {
  it.each(['# Just a moment…', 'Please wait while we load your account', 'Loading…', 'Redirecting to your dashboard', 'Checking your browser…', '正在加载…', '请稍候', '正在跳转'])('waits on %s', words => {
    expect(isTransition(words, false, false)).toBe(true)
    expect(isTransition(words, true, true)).toBe(false)
  })
  it('respects whole-page busy signals without confusing ordinary content, frames or personal actions with waiting', () => {
    expect(isTransition('', true, false)).toBe(true)
    expect(isTransition('', false, false)).toBe(false)
    expect(isTransition('# Loading a file with Node.js', false, false)).toBe(false)
    expect(isTransition('Loading…\n' + 'article '.repeat(100), false, false)).toBe(false)
    for (const words of ['Loading failed', 'Please wait. Click to continue', 'Please wait\n(a page inside this one)', '正在加载失败', '请稍候，输入验证码', 'Verify you are human', 'Sign in', 'Are you human?', 'Access denied']) {
      expect(isTransition(words, true, false), words).toBe(false)
    }
  })
  it('has a deadline, aborts immediately and only retries transient document changes', async () => {
    let reads = 0
    expect(await observe(async () => { reads++; return undefined }, undefined, 30)).toBeUndefined()
    expect(reads).toBe(0)
    expect(await observe(async () => { await pause(250); return 'too late' }, undefined, 400)).toBeUndefined()
    const stop = new AbortController()
    const aborted = observe(async () => { stop.abort(); return new Promise<never>(() => {}) }, stop.signal)
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
    await expect(observe(async () => 'unexpected', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    await expect(observe(async () => { throw new Error('Connection lost') })).rejects.toThrow('Connection lost')
    let first = true
    expect(await observe(async () => {
      if (first) { first = false; throw new Error('Execution context was destroyed.') }
      return 'Read the new document'
    })).toBe('Read the new document')
  })
})
