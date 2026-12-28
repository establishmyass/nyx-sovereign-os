/**
 * Check workspace deliverables without relying on a model's description of the file.
 * @module @nyx-os/agent/goals/evidence
 */
import type { Goal, GoalFile, GoalReceipt, GoalReport, GoalStep, GoalWorker } from './types.ts'

const MAX_FILES = 24

/** Keep an explicit list for names with spaces, unusual extensions or several required outputs. */
export function fileList(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  if (values.length > MAX_FILES || values.some(path => typeof path !== 'string' || path.trim() === '' || path.length > 500)) {
    throw new Error(`List up to ${MAX_FILES} nonempty workspace paths.`)
  }
  return [...new Set((values as string[]).map(path => path.trim()))]
}

/** Also check names in plain requests and older goals, even if the worker omits them from the list. */
function namedIn(words: string): string[] {
  const local = words.replace(/https?:\/\/[^\s<>]+/giu, ' ').replace(/(\p{Script=Han})(?=[a-z0-9])/giu, '$1 ')
  const names = /(?:^|[\s"'`(<[，。：“、])((?:\.\/)?[\p{L}\p{N}_./-]{1,480}\.(?:md|txt|csv|tsv|docx?|xlsx?|pptx?|pdf|rtf|od[ts]|html?|jsonl?|xml|ya?ml|png|jpe?g|webp|gif|svg|mp[34]|wav|zip|py|tsx?|js|css))(?=$|[^a-z0-9_])/giu
  return Array.from(local.matchAll(names), match => match[1]!)
}

export function writes(steps: readonly GoalStep[]): string[] {
  return steps.flatMap(({ ok, input, tool }) => {
    if (!ok || !['fs_write', 'fs_edit'].includes(tool)) return []
    try {
      const { path } = JSON.parse(input) as { path?: string }
      return typeof path === 'string' ? [path] : []
    } catch { return [] }
  })
}

export async function checkFiles(worker: GoalWorker, goal: Goal, report: GoalReport, review: string, steps: readonly GoalStep[], outputs: ReadonlyMap<string, string | null> = new Map()): Promise<GoalReceipt> {
  const declared = [...goal.files, ...report.files ?? []]
  // The owner can specify an explicit list of deliverables. Review prose may
  // cite other filenames (e.g. a checksum manifest inside a source document).
  // Never let an agent-supplied list suppress checks from the original request.
  const commentary = goal.files.length ? [] : [report.text, review]
  const names = [goal.wish, goal.doneWhen, ...commentary].flatMap(namedIn)
    .filter(name => !declared.some(file => file.endsWith(` ${name}`)))
  const checked = goal.notes.split('\n').filter(line => /^\s*[-*]\s+\[[xX]\]/.test(line)).flatMap(namedIn)
  const paths = new Set([...declared, ...names, ...checked, ...outputs.keys(), ...writes(steps)].map(p => p.replace(/^\.\//, '')))
  const files: GoalFile[] = []
  const missing: string[] = []
  for (const path of paths) {
    if (files.length + missing.length >= MAX_FILES) {
      missing.push('Too many files to verify in one check.')
      break
    }
    const safe = !path.includes('\\') && !path.includes(':') && path.split('/').every(part => part !== '' && !part.startsWith('.'))
    const mayRead = !goal.tools || goal.tools.split(',').includes('fs_read')
    const file = safe && mayRead ? await worker.inspect?.(path, goal).catch(() => undefined) : undefined
    const expected = outputs.get(path)
    if (file === undefined || file.size <= 0 || (expected && file.sha256 !== expected)) missing.push(path)
    else files.push(file)
  }
  return { at: Date.now(), review, files, missing }
}
