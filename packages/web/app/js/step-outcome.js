/** Older histories did not persist a tool failure code. Only use the text fallback for those entries.
 * @param {{toolFailure?: string, content: string}} message */
export function savedFailure(message) {
  if (message.toolFailure === 'failed' || message.toolFailure === 'blocked') return message.toolFailure
  if (/^(Sentinel|The owner said no|Nobody answered|Tool ")/.test(message.content)) return 'blocked'
  if (/^(Error|This step did not run|Nyx restarted)/.test(message.content)) return 'failed'
  return undefined
}

/** Decode only a complete helper reply. Never search for a status inside logs, excerpts or model text.
 * @param {string} output */
function serverReport(output) {
  const start = '<<<SPOTLIGHT_UNTRUSTED_DATA origin="server_change" trust="untrusted">>>\n'
  const end = '\n<<<END_SPOTLIGHT_UNTRUSTED_DATA>>>'
  const lookup = start.replace('server_change', 'server_look')
  const prefix = output.startsWith(lookup) ? lookup : start
  const data = output.startsWith(prefix) && output.endsWith(end) ? output.slice(prefix.length, -end.length) : output
  try {
    const report = JSON.parse(data)
    return prefix === lookup && report?.recovered !== true ? undefined : report
  } catch { return undefined }
}

/** @param {string} name @param {string} output @param {boolean} ok @param {boolean} blocked
 * @returns {'blocked'|'failed'|'unconfirmed'|'done'|'later'} */
export function stepOutcome(name, output, ok, blocked) {
  if (name === 'server_change' && !ok) {
    // On older builds a restart was stored as a blocked step even after execution had begun.
    if (output === 'Nyx restarted while this step was running. It may or may not have finished, and it was not started again. Check the result before you try it once more.') return 'unconfirmed'
    if (output === "The owner said no to this step, so it did not run. Don't try to reach the same result another way. Ask what they would like instead." ||
        output === 'Nobody answered in time, so this step did not run. Tell the owner what you wanted to do and why.' ||
        output === 'The owner did not approve this step, so it did not run.') return 'blocked'
  }
  if (blocked) return 'blocked'
  if (ok && output.startsWith('[Not done yet]')) return 'later'
  if (name !== 'server_change') return ok ? 'done' : 'failed'
  const report = serverReport(output)
  if (report?.state === 'failed') return 'failed'
  if (['cut off', 'unknown', 'waiting', 'running'].includes(report?.state)) return 'unconfirmed'
  if (!ok) return 'failed'
  if (report?.state === 'done' && report.what === 'changes' && typeof report.did === 'string' && report.did.trim()) return 'done'
  return 'unconfirmed'
}
