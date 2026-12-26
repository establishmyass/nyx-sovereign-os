/**
 * Google's Play Services on the virtual phone sometimes die by themselves. Android then ends every app that uses
 * something of theirs, such as the fonts of the web view, and says so in its log. That is no fault of the app.
 *
 * @param {string} log Android's log from the start of the part that ended
 * @param {string} app the app's name
 * @returns {string | undefined} the line that says so, unless the app also went down by itself
 */
export function endedByPlayServices(log, app) {
  const lines = log.split('\n')
  const name = app.replaceAll('.', '\\.')
  // Java writes "Process: <app>, PID: 1", a crash below it ">>> <app> <<<", and an app that hangs "ANR in <app>".
  if (lines.some(line => new RegExp(`Process: ${name},|>>> ${name} <<<|ANR in ${name}(?![\\w.])`).test(line))) return undefined
  return lines.find(line => new RegExp(`Killing \\d+:${name}/\\S+ .*depends on provider com\\.google\\.android\\.gms/.* in dying proc`).test(line))?.trim()
}
