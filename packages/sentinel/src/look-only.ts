/**
 * Recognizes a small set of state queries. Anything else follows the owner's normal command policy.
 * @module @nyx-os/sentinel/look-only
 */

// These options have no file arguments. Only df, du and ls also accept paths, checked separately.
const OPTIONS = new Map<string, RegExp>([
  ['df', /^-(?:[ahHiklmPT]+|-human-readable)$/],
  ['du', /^-(?:[ahckmsx]+|[ahckmsx]*d\d{1,4}|-(?:max-depth=\d{1,4}|summarize|human-readable|one-file-system))$/],
  ['ls', /^-(?:[1aAdFghilnpqrSstUX]+|-color=(?:auto|never|always))$/],
  ['free', /^-[bhklmgtw]+$/],
  ['uptime', /^-[ps]$/],
  ['uname', /^-[aimnoprsv]+$/],
  ['nproc', /^--all$/],
  ['whoami', /^--version$/],
  ['id', /^-[gGnru]+$/],
  ['lscpu', /^-[abceJx]+$/],
  ['lsblk', /^-[abdfijlmnoprstx]+$/],
  ['pwd', /^-[LP]$/],
])
const PATHS = new Set(['df', 'du', 'ls'])
const PLAIN_WORD = /^[\w./:=,@%+~-]+$/

/** A number is a count only immediately after its flag. All filters read from the pipe. */
function filterOnly(program: string, words: string[]): boolean {
  if (program === 'wc') return words.every(word => /^-[clmw]+$/.test(word))
  if (program === 'sort') return words.every(word => /^-(?:[hnru]+|k\d+(?:,\d+)?)$/.test(word))
  if (program !== 'head' && program !== 'tail') return false
  const [first = '', second = ''] = words
  return words.length === 0 || (words.length === 1 && /^-[nc]?\d+$/.test(first))
    || (words.length === 2 && /^-[nc]$/.test(first) && /^\d+$/.test(second))
}

export function isLookOnlyCommand(command: unknown, allowsPath?: (path: string) => boolean): boolean {
  if (typeof command !== 'string' || command.length > 500 || /[\r\n]/.test(command)) return false
  // Leaving error messages out is the only redirect that is allowed.
  const parts = command.replace(/[ \t]2>[ \t]?\/dev\/null(?=[ \t;|&]|$)/g, ' ').split(/(;|&&|\|\||\|)/)
  for (let i = 0; i < parts.length; i += 2) {
    const [program = '', ...words] = (parts[i] ?? '').replace(/^[ \t]+|[ \t]+$/g, '').split(/[ \t]+/)
    if (program === '' && i === parts.length - 1 && parts[i - 1] === ';') continue
    if (!words.every(word => PLAIN_WORD.test(word))) return false
    if (parts[i - 1] === '|') {
      if (!filterOnly(program, words)) return false
      continue
    }
    const options = OPTIONS.get(program)
    if (!options) return false
    for (let n = 0; n < words.length; n++) {
      const word = words[n]!
      if (program === 'du' && word === '-d' && /^\d{1,4}$/.test(words[n + 1] ?? '')) { n++; continue }
      if (word.startsWith('-')) {
        if (!options.test(word)) return false
      } else if (!PATHS.has(program) || allowsPath?.(word) === false) return false
    }
  }
  return true
}
