/** Checks for the audio + data channel agreement, before giving a provider an offer or the device an answer. */
import { isIP } from 'node:net'
import { isBlockedPrivateIp, isHostersOwn } from '@nyx-os/kernel'

function sessionLines(sdp: string): string[] {
  const lines = sdp.trimEnd().split(/\r?\n/)
  const media = lines.filter(line => line.startsWith('m='))
  if (Buffer.byteLength(sdp) > 65_536 || lines[0] !== 'v=0' || lines.some(line => !/^[a-z]=[ -~]+$/.test(line)) ||
    media.length !== 2 || !media.some(line => /^m=audio \d+ UDP\/TLS\/RTP\/SAVPF /.test(line)) ||
    !media.some(line => /^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(line)) ||
    !lines.some(line => /^a=fingerprint:sha-256 (?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(line))) {
    throw new Error('Expected DTLS audio and data.')
  }
  return lines
}

/** The device initiates ICE. Do not disclose its list of interfaces to the signaling server. */
export function audioOffer(offer: string): string {
  return sessionLines(offer)
    .filter(line => !/^a=\s*(?:candidate|end-of-candidates|remote-candidates)\b/i.test(line))
    .map(line => line.replace(/([= ])IN IP[46] \S+$/i, '$1IN IP4 0.0.0.0'))
    .join('\r\n') + '\r\n'
}

/** The service may not steer a device's ICE checks at private addresses other than an explicitly configured IP. */
export function audioAnswer(answer: string, address: string, key: string): string {
  if (key && answer.includes(key)) throw new Error('Rejected SDP.')
  const host = new URL(address).hostname.replace(/^\[|\]$/g, '')
  const lines = sessionLines(answer)
  let candidates = 0
  for (const line of lines) {
    if (!/^a=\s*(?:candidate|remote-candidates)\s*:/i.test(line)) continue
    const ip = /^a=candidate:\S+ \d+ (?:udp|tcp) \d+ (\S+) \d+ typ (?:host|relay|srflx)(?: |$)/i.exec(line)?.[1]
    if (!ip || !isIP(ip) || ip.includes('%') || isHostersOwn(ip) ||
      (isBlockedPrivateIp(ip) && ip !== host && !(host === 'localhost' && (ip === '127.0.0.1' || ip === '::1')))) {
      throw new Error('Unexpected ICE destination.')
    }
    candidates += 1
  }
  if (!candidates) throw new Error('Missing ICE destination.')
  return lines.join('\r\n') + '\r\n'
}
