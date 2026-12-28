/**
 * Literal-safe system prompt and dynamic runtime-context registry.
 * Never interprets or crashes on `{{secret:ENV_VAR}}` or arbitrary user braces.
 * @module @nyx-os/kernel/prompt
 */

import type { Disposer } from './kernel.ts'

/** A lasting helper that reads the prompt instead of Nyx. */
export interface PromptReader {
  readonly id: string
  readonly name: string
  readonly job: string
}

export interface PromptSectionSpec {
  readonly name: string
  readonly order: number
  /** The primary Bot has no reader. A bounded turn also has a tool scope, even when empty. */
  readonly render: (reader?: PromptReader, tools?: ReadonlySet<string>) => string
}

export interface RenderedPromptPart {
  readonly name: string
  readonly order: number
  readonly text: string
}

export interface AssembledPrompt {
  readonly systemPrompt: string
  readonly runtimeContext: string
  readonly sections: readonly RenderedPromptPart[]
  readonly contexts: readonly RenderedPromptPart[]
}

/** Registry assembling ordered static system sections and dynamic runtime contexts. */
export class SystemPromptRegistry {
  private readonly sectionMap = new Map<string, PromptSectionSpec>()
  private readonly contextMap = new Map<string, PromptSectionSpec>()

  registerSection(spec: PromptSectionSpec): Disposer {
    this.sectionMap.set(spec.name, spec)
    return () => {
      if (this.sectionMap.get(spec.name) === spec) {
        this.sectionMap.delete(spec.name)
      }
    }
  }

  registerContext(spec: PromptSectionSpec): Disposer {
    this.contextMap.set(spec.name, spec)
    return () => {
      if (this.contextMap.get(spec.name) === spec) {
        this.contextMap.delete(spec.name)
      }
    }
  }

  assemble(reader?: PromptReader, tools?: ReadonlySet<string>): AssembledPrompt {
    const sections = [...this.sectionMap.values()]
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
      .map(spec => ({ name: spec.name, order: spec.order, text: spec.render(reader, tools).trim() }))
      .filter(part => part.text.length > 0)

    const contexts = [...this.contextMap.values()]
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
      .map(spec => ({ name: spec.name, order: spec.order, text: spec.render(reader, tools).trim() }))
      .filter(part => part.text.length > 0)

    return {
      systemPrompt: sections.map(part => part.text).join('\n\n'),
      runtimeContext: contexts.map(part => part.text).join('\n\n'),
      sections,
      contexts,
    }
  }
}
