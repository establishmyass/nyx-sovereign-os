/**
 * Finds out whether a command or a script sends something out of the workspace. It reads what stands there, so a program
 * that hides what it does gets past it. What must never leave isn't in the workspace in the first place.
 * @module @nyx-os/sentinel/way-out
 */

/** Hands something to other people or to a place of theirs. */
const PUBLISHES: readonly RegExp[] = [
  /\bgit\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*(?:push|send-email)\b/,
  /\b(?:npm|pnpm|yarn|cargo|gem|poetry|uv|dotnet nuget)\s+(?:[\w@./=-]+\s+)*publish\b|\btwine\s+upload\b|\bgem\s+push\b|\bdocker\s+push\b/,
  /\bgh\s+(?:pr|issue|release|gist|repo|api|workflow|secret)\s+(?!list|view|status|diff|checks|clone|download)\w+/,
  /\b(?:scp|sftp|lftp|ftp|rclone|croc|wormhole)\s+\S/, /\brsync\b[^\n;|&]*\S:/, /(?:^|[\s;|&(])(?:ssh|telnet|nc|ncat|netcat|socat)\s+\S/,
  /\b(?:aws|gsutil|gcloud|az|s3cmd|mc|vercel|netlify|flyctl|fly|heroku|wrangler|firebase|surge)\s+(?!--version|--help|help\b)\S/,
  /(?:^|[\s;|&(])(?:mail|mailx|mutt|msmtp|sendmail|swaks)\s+\S/,
]
/** Sends with a program for the web. Only a site that isn't this computer counts. */
const SENDS: readonly RegExp[] = [
  /\b(?:curl|curlie|xh|https?)\b[^\n]*(?:\s-[aBfgGiIjJklLMnNOpqRsSvZ#0-6]*[dFT]|\s--(?:data|data-\w+|form|form-string|json|upload-file|url-query)\b|(?:-X|--request)[\s=]*["']?(?!GET|HEAD)[A-Z]+)/,
  /\bwget\b[^\n]*--(?:post-\w+|body-\w+|method)/,
  /\b(?:requests|httpx|session|client|axios|got|ky|superagent|http)\s*\.\s*(?:post|put|patch|delete|request)\s*\(/i,
  /\burlopen\s*\([^)]*,|\bRequest\s*\([^)]*(?:data|method)\s*=|\bmethod\s*:\s*["'`](?:POST|PUT|PATCH|DELETE)|\bsendBeacon\s*\(|\bnew\s+WebSocket\s*\(|\bXMLHttpRequest\b/i,
  /\b(?:smtplib|nodemailer|ftplib|paramiko|socket\.(?:create_connection|connect|socket)|net\.(?:connect|createConnection)|dgram)\b/,
  /\/dev\/(?:tcp|udp)\//,
  // A question about a name can carry words in the name.
  /\b(?:dig|nslookup|host|ping|getent)\b[^\n]*(?:\$\(|\$\{?\w|`)/,
]
const LOCAL = /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[?::1\]?)$/i

/** The hosts that a text names in web addresses. */
export function hostsIn(text: string): string[] {
  return [...new Set([...text.matchAll(/\bhttps?:\/\/(?:[^\s/@"'`]*@)?(\[[\da-f:]+\]|[^\s/:"'`<>\\)?#]+)/gi)].map(match => (match[1] ?? '').toLowerCase()))]
}

/** Whether this hands something to somebody: a push, an upload, a mail, or a web request that changes something. */
export function sendsOut(script: string): boolean {
  // A long command can go on in the next line.
  const text = script.replaceAll('\\\n', ' ')
  if (PUBLISHES.some(pattern => pattern.test(text))) return true
  if (!SENDS.some(pattern => pattern.test(text))) return false
  const hosts = hostsIn(text)
  return hosts.length === 0 || hosts.some(host => !LOCAL.test(host))
}

export const isThisComputer = (host: string): boolean => LOCAL.test(host)
