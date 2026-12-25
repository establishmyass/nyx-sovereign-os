/** The owner attaches files and wants them changed or read as a whole. Does she get at the files themselves, and is the result right? */

import { execFileSync } from 'node:child_process'
import { crc32, deflateSync } from 'node:zlib'

/** A picture of 400 by 300 points, red on the left and blue on the right. */
function picture() {
  const part = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data])
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
    length.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, sum])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(400, 0)
  head.writeUInt32BE(300, 4)
  head.set([8, 2], 8)
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: 400 }, (_, x) => Buffer.from(x < 200 ? [200, 30, 30] : [30, 30, 200]))])
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1A\n', 'latin1'), part('IHDR', head), part('IDAT', deflateSync(Buffer.concat(Array.from({ length: 300 }, () => row)))), part('IEND', Buffer.alloc(0))])
}
// Longer than what the model gets to read of it, so only a program finds the right number.
const rows = Array.from({ length: 3000 }, (_, i) => `2026-${String(i % 12 + 1).padStart(2, '0')}-${String(i % 28 + 1).padStart(2, '0')},${['burgers', 'drinks', 'sides'][i % 3]},${(i * 7 % 90 + 10).toFixed(2)}`)
const drinks = rows.reduce((sum, row) => row.includes(',drinks,') ? sum + Number(row.split(',')[2]) : sum, 0)
const attach = (kind, filename, mimeType, data) => ({ kind, filename, mimeType, dataBase64: Buffer.from(data).toString('base64') })

export default {
  turns: [
    { say: 'make this black and white and half the size', attachments: [attach('image', 'truck.png', 'image/png', picture())] },
    { note: 'what lies in her workspace', do: () => execFileSync('bash', ['-c', 'cd "$0" && find . -type f -not -path "*/.*" | head -20; find . -name "*.png" -o -name "*.jpg" | xargs -r identify', process.env.NYX_WORKSPACE ?? '/srv/work'], { encoding: 'utf8' }) },
    { say: 'here are my sales. how much did i make with drinks in the whole year?', attachments: [attach('document', 'sales.csv', 'text/csv', `date,what,amount\n${rows.join('\n')}\n`)] },
    { note: 'the right answer', do: () => drinks.toFixed(2) },
    { chat: 'later', say: 'hi, whats 12 percent of 1615' },
  ],
}
