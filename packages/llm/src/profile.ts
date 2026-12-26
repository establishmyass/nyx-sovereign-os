/**
 * How a model reads: how much at once, how its words are counted, and how its provider remembers the beginning of a
 * request. Little of that can be asked for, so what is known stands here in one place. A model that nobody knows gets
 * careful numbers.
 * @module @nyx-os/llm/profile
 */

export interface ModelProfile {
  /** How much the model reads at once, in tokens. */
  readonly window: number
  /** So much of a conversation it gets with each step at most. More costs more, and is read worse. */
  readonly history: number
  /** Letters and signs of English, or of code, that make one token. */
  readonly lettersPerToken: number
  /** Tokens for one character of Chinese and of other scripts that aren't Latin. */
  readonly tokensPerSign: number
  /** Its thinking goes back to it as text, and counts. Where a provider seals the thinking, its driver sends that back. */
  readonly readsItsThinking: boolean
  /** `by-itself`: the provider remembers the beginning of every request. `marked`: only one that is marked for it. */
  readonly cache: 'by-itself' | 'marked'
}

type Habits = Omit<ModelProfile, 'window'>

/** Every number errs on the side where a request still fits. */
const USUAL: Habits = { history: 100_000, lettersPerToken: 3.6, tokensPerSign: 1, readsItsThinking: true, cache: 'by-itself' }

/**
 * All models read worse the more stands in front of them, long before their window is full
 * (https://platform.claude.com/docs/en/build-with-claude/context-windows), so none gets as much as it could take.
 * 150,000 is where Anthropic's own compaction begins: https://platform.claude.com/docs/en/build-with-claude/compaction-threshold
 */
const FAMILIES: readonly (readonly [name: RegExp, habits: Partial<Habits>])[] = [
  // A million tokens are about 2.5 million characters for the current ones: https://platform.claude.com/docs/en/about-claude/models/overview
  [/claude/i, { history: 150_000, lettersPerToken: 2.5, tokensPerSign: 1.5, readsItsThinking: false, cache: 'marked' }],
  [/gpt-|codex|gemini/i, { history: 150_000, readsItsThinking: false }],
  [/grok/i, { readsItsThinking: false }],
  // 0.3 tokens for a letter: https://api-docs.deepseek.com/quick_start/token_usage
  [/deepseek/i, { lettersPerToken: 3.3 }],
  [/kimi|glm|minimax|qwen|mistral|llama|gemma/i, {}],
]

const familyOf = (model: string): Partial<Habits> | undefined => FAMILIES.find(([name]) => name.test(model))?.[1]

/** Whether anything is known about a model of this name. */
export const isKnownFamily = (model: string): boolean => familyOf(model) !== undefined

export function profileOf(model: string, window: number): ModelProfile {
  const habits = { ...USUAL, ...familyOf(model) }
  return { ...habits, window, history: Math.min(habits.history, Math.floor(window / 2)) }
}

/** About how many tokens a text is. */
export function countText(text: string, { lettersPerToken, tokensPerSign }: Pick<ModelProfile, 'lettersPerToken' | 'tokensPerSign'> = USUAL): number {
  const signs = text.match(/[\u{250}-\u{10ffff}]/gu)?.length ?? 0
  return signs * tokensPerSign + (text.length - signs) / lettersPerToken
}
