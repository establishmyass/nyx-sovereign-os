/** Waiting for pages that replace themselves, without doing the preceding action again. */
import { setTimeout as pause } from 'node:timers/promises'

/** Only short, passive screens. A heading in an article, a form or a drawing isn't a loading screen. */
export function isTransition(text: string, busy: boolean, interactive: boolean): boolean {
  if (interactive || text.length > 600 || /\((?:drawn by the page|a page inside this one)/.test(text)) return false
  const status = text.replace(/^#+\s*/gm, '').trim()
  if (/\b(?:failed|error|denied|expired|try again|click|tap|enter|confirm|select|press|sign in|are you human|verify (?:that )?you)\b|失败|错误|拒绝|过期|重试|点击|输入|确认|选择|请验证/i.test(status)) return false
  if (busy && status.length < 200) return true
  return /^(?:(?:please wait|just a moment|loading|redirecting|processing|signing (?:you )?in|checking your browser|verifying (?:your browser|your connection))(?=$|[.!…,\n]| (?:while|to|the page|your request|please wait)\b)|(?:正在(?:加载|跳转|处理|登录|检查|验证)|请稍(?:等|候)))/i.test(status)
}

/** A document can disappear between finding a frame and reading it. Only its observation may be retried. */
export function lostDocument(error: unknown): boolean {
  return error instanceof Error && /^(?:Execution context was destroyed|Cannot find context with specified id|Cannot find default execution context|No frame for given id found|Inspected target navigated)/i.test(error.message)
}

/** The callback observes the same tab. It must never navigate, send input or repeat a submission. */
export async function observe<T>(read: (until: AbortSignal) => Promise<T | undefined>, signal?: AbortSignal, budgetMs = 8000): Promise<T | undefined> {
  const limit = AbortSignal.timeout(Math.ceil(budgetMs))
  const until = signal === undefined ? limit : AbortSignal.any([limit, signal])
  const { promise: expired, resolve } = Promise.withResolvers<undefined>()
  const finish = (): void => resolve(undefined)
  until.addEventListener('abort', finish, { once: true })
  try {
    for (let delay = 300; !until.aborted; delay = Math.min(delay + 150, 900)) {
      await pause(delay, undefined, { signal: until })
      try {
        const result = await Promise.race([read(until), expired])
        if (result !== undefined && !until.aborted) return result
      } catch (error) {
        if (!lostDocument(error)) throw error
      }
    }
  } catch (error) {
    if (!limit.aborted) throw error
  } finally {
    until.removeEventListener('abort', finish)
  }
  signal?.throwIfAborted()
  return undefined
}
