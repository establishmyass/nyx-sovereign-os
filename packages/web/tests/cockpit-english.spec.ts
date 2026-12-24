import { describe, expect, it } from 'vitest'
import { ENGLISH } from '../src/cockpit-english.ts'
import { renderCockpitHtml } from '../src/index.ts'

const CHINESE = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/
const page = (language: 'en' | 'zh'): string => renderCockpitHtml({ basePath: '/cockpit', title: 'Nyx', browserLivePath: '/browser-live/' }, language)

describe('the advanced view in two languages', () => {
  it('has no Chinese left in English, apart from the link and the end of a sentence', () => {
    const left = page('en').split('\n')
      .filter(line => CHINESE.test(line) && !/^\s*(?:\/\/|\*|\/\*)/.test(line))
      .filter(line => !line.includes('?lang=zh') && !line.includes('const sMatch ='))
    expect(left).toEqual([])
    expect(page('zh')).toContain('对话与委托')
  })

  it('keeps the page\'s own code whole', () => {
    // A straight quote or a `<` in a translation could end a text of the page too early.
    expect(Object.values(ENGLISH).filter(text => /['"`<>\\\n]/.test(text))).toEqual([])
    for (const language of ['en', 'zh'] as const) {
      const scripts = [...page(language).matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1] ?? '')
      expect(scripts.length).toBeGreaterThan(0)
      for (const script of scripts) expect(() => new Function(`async () => {${script}\n}`)).not.toThrow()
    }
  })
})
