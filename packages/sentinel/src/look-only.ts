/**
 * Recognizes commands that only show the state of the computer, so that the owner isn't asked about them.
 * Whatever is not clearly one of them counts as a command that acts.
 * @module @nyx-os/sentinel/look-only
 */

/** Programs that can't change anything, whatever their options are, and don't print what is in a file. */
const STATE = new Set(['df', 'du', 'free', 'uptime', 'uname', 'nproc', 'whoami', 'id', 'lscpu', 'lsblk', 'ls', 'pwd', 'arch'])
/** Filters for the output of the programs above. Without a file name they read only that. */
const FILTERS = new Set(['sort', 'head', 'tail', 'wc'])
/** Options of a filter: `-n 5`, `-20`, `-rh`, `-k2`. `sort -o` writes a file, so letters are named one by one. */
const FILTER_OPTION = /^(?:-[nrhk]*\d*(?:,\d+)?|-[lcwu]|\d+)$/
/** Letters, digits and signs that mean nothing to a shell. No quotes, variables, wildcards, or anything that starts another command. */
const PLAIN_WORD = /^[\w./:=,@%+~-]+$/

export function isLookOnlyCommand(command: unknown): boolean {
  if (typeof command !== 'string' || command.length > 500) return false
  // Leaving error messages out is the only redirect that is allowed.
  const parts = command.replace(/\s2>\s?\/dev\/null(?=\s|;|$)/g, ' ').split(/(;|&&|\|\||\|)/)
  for (let i = 0; i < parts.length; i += 2) {
    const [program = '', ...words] = (parts[i] ?? '').replace(/^[ \t]+|[ \t]+$/g, '').split(/[ \t]+/)
    const isPiped = parts[i - 1] === '|'
    if (program === '' && i === parts.length - 1 && parts[i - 1] === ';') continue
    if (!words.every(word => PLAIN_WORD.test(word))) return false
    if (isPiped && FILTERS.has(program)) {
      if (!words.every(word => FILTER_OPTION.test(word))) return false
    } else if (!STATE.has(program)) {
      return false
    }
  }
  return true
}
