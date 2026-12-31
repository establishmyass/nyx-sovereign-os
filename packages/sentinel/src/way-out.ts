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
  /\b(?:node:tls|tls\.connect|openssl\s+s_client)\b|\bcurl\b[^\n;|&]*\s(?:-K|--config\b)/,
  /\b(?:curl|curlie|xh|https?)\b[^\n]*(?:\s-[aBfgGiIjJklLMnNOpqRsSvZ#0-6]*[dFT]|\s--(?:data|data-\w+|form|form-string|json|upload-file|url-query)\b|(?:-X|--request)[\s=]*["']?(?!GET|HEAD)[A-Z]+)/,
  /\bwget\b[^\n]*--(?:post-\w+|body-\w+|method)/,
  /\b(?:requests|httpx|session|client|axios|got|ky|superagent|http)\s*\.\s*(?:post|put|patch|delete|request)\s*\(/i,
  /\burlopen\s*\([^)]*,|\bRequest\s*\([^)]*(?:data|method)\s*=|\bmethod\s*:\s*["'`](?:POST|PUT|PATCH|DELETE)|\bsendBeacon\s*\(|\bnew\s+WebSocket\s*\(|\bXMLHttpRequest\b/i,
  /\b(?:smtplib|nodemailer|ftplib|paramiko|socket\.(?:create_connection|connect|socket)|net\.(?:connect|createConnection)|dgram)\b/,
  /\/dev\/(?:tcp|udp)\//,
  // A question about a name can carry words in the name.
  /\b(?:dig|nslookup|host|ping|getent)\b[^\n]*(?:\$\(|\$\{?\w|`)/,
]
/** Programs and parts of programs that reach the internet at all. */
const REACHES = /\b(?:curl|curlie|xh|https?|wget|aria2c|lynx|w3m|links2?|elinks|dig|nslookup|host|drill|whois|ping6?|traceroute|getent|git|requests|httpx|aiohttp|urllib3?|http\.client|socket|axios|fetch|undici|node:(?:https?|net|dns|dgram)|WebSocket|LWP|Net::HTTP|file_get_contents)\b/
/** Programs that take an address or a name as a word of their own, also without "https://". */
const ASKS = /^(?:curl|curlie|xh|https?|wget|aria2c|lynx|w3m|links2?|elinks|dig|nslookup|host|drill|whois|ping6?|traceroute|getent|resolvectl)$/
/** What follows these options is a file, a header or a number, and no address. */
const HAS_VALUE = /^(?:-[oAbDeKmuHPUTFdX]|--(?:output|output-document|user-agent|cookie|cookie-jar|header|referer|max-time|connect-timeout|retry|config|cacert|cert|key|range|user|directory-prefix|data\S*|form|write-out|limit-rate|proto))$/
const NAME = /^(?:[^\s/@]+@)?(?:(?:[\w-]+\.)+[a-z][a-z\d-]+|\d{1,3}(?:\.\d{1,3}){3})\.?(?::\d+)?(?:[/?].*)?$/i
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

/** Whether a push or an upload stands there that needs no address, because the place is known already. */
export function publishes(script: string): boolean { return PUBLISHES.some(pattern => pattern.test(script)) }

/** Whether this could reach the internet at all. */
export function goesOut(text: string): boolean { return sendsOut(text) || REACHES.test(text) || hostsIn(text).some(host => !LOCAL.test(host)) }

/** Addresses and names that a command asks for without "https://" in front, such as `curl example.com/a` or `dig example.com`. */
export function bareAddressesIn(command: string): string[] {
  const found: string[] = []
  for (const part of command.replaceAll('\\\n', ' ').split(/[;|&\n(){}`]+/)) {
    // Git and older ways to fetch something name a place in ways of their own.
    for (const [, host = '', rest = ''] of part.matchAll(/\b(?:ftps?|sftp|ssh|git|wss?|telnet|gopher|dict|ldaps?|tftp|smb):\/\/(?:[^\s/@"'`]*@)?([^\s/"'`<>]+)([^\s"'`<>]*)/gi)) found.push(`https://${host}${rest}`)
    for (const [, host = '', rest = ''] of part.matchAll(/(?:^|\s)["']?[\w.-]+@((?:[\w-]+\.)+[a-z][a-z\d-]+):([^\s"'`]+)/gi)) found.push(`https://${host}/${rest}`)
    const words = part.match(/"[^"]*"|'[^']*'|\S+/g)?.map(word => word.replace(/^["']|["']$/g, '')) ?? []
    const start = words.findIndex(word => ASKS.test(word.split('/').at(-1) ?? ''))
    if (start < 0) continue
    for (let i = start + 1; i < words.length; i += 1) {
      const word = words[i] ?? ''
      if (HAS_VALUE.test(word)) i += 1
      else if (!word.startsWith('-') && NAME.test(word)) found.push(`https://${word}`)
    }
  }
  return found
}

/** What a command sends along beside the address: headers, cookies, names and passwords. The kind of answer that it wants says nothing. */
export function sentBeside(command: string): string {
  if (!/\b(?:curl|curlie|xh|https?|wget)\b/.test(command)) return ''
  return [...command.matchAll(/(?:\s-[a-zA-Z]*[HAube]\s*|\s--(?:header|user-agent|user|cookie|referer|proxy-user|proxy-header|oauth2-bearer|http-user|http-password)(?:\s+|=))("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g)]
    .map(match => (match[1] ?? '').replace(/^["']|["']$/g, '')).filter(words => !/^(?:accept|content-type|cache-control|range|if-[\w-]+)\s*:|^mozilla\/5\.0\b/i.test(words)).join(' ')
}

/** Names of files that stand in a command or a script, with the most likely ones first. */
export function filesNamedIn(text: string): string[] {
  return [...new Set(text.replace(/\bhttps?:\/\/\S+/g, ' ').match(/(?<![\w@:])(?:~|\.{1,2})?\/?[\w][\w./-]*(?<![./])/g) ?? [])].filter(name => name.includes('/') || /\.[a-z]\w{0,5}$/i.test(name)).slice(0, 12)
}
/** Whether a command runs this file, and doesn't only look at it. */
export function runsFile(command: string, name: string): boolean {
  // A separate "node --version" says nothing about whether a later file
  // is executed. Only exclude a final, single, literal read. Keep pipelines,
  // substitutions, redirections, compound programs and ambiguous cases guarded.
  const prefix = command.lastIndexOf(';')
  const last = command.slice(prefix+1).trim()
  if (/^[\w./-]+$/.test(name) && !/[$\x60\\\n]/.test(command) && command.indexOf(name) > prefix &&
      command.indexOf(name) === command.lastIndexOf(name) && !/['"]/.test(command.slice(0,prefix+1))) {
    const read = /^(?:cat|head|tail|sed\s+-n\s+(?:'\d+(?:,\d+)?p'|"\d+(?:,\d+)?p"|\d+(?:,\d+)?p))\s+([\w./-]+)$/.exec(last)
    if (read?.[1] === name && !name.startsWith('-')) return false
  }
  const isScript = /\.(?:sh|bash|py|m?[jt]s|c[jt]s|rb|pl|php|lua)$/i.test(name) || !/\.\w+$/.test(name)
  return isScript && (/\b(?:python[\d.]*|node|deno|bun|tsx|npx|uvx?|ruby|perl|php|lua|bash|sh|zsh|dash|source|nohup|setsid|xargs|env|pytest)\b|(?:^|[\s;&|])\.\s/.test(command)
    || command.split(/[;&|\n]+/).some(part => part.trim().split(/\s/)[0] === name))
}

export const isThisComputer = (host: string): boolean => LOCAL.test(host)
