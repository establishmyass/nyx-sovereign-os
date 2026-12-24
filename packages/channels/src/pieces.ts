/**
 * Chat apps refuse or cut long messages, so a long answer goes out as several.
 * @module @nyx-os/channels/pieces
 */

const FENCE = /^```.*$/gm

/** Split at a paragraph, a line, a sentence or a space, whichever comes last in the piece. Code stays readable in each piece. */
export function splitMessage(text: string, limit: number): string[] {
  const pieces: string[] = []
  let rest = text.trim()
  while (rest.length > limit) {
    // Leave room to close a code block.
    const room = limit - 4
    const part = rest.slice(0, room)
    const cut = [
      part.lastIndexOf('\n\n'),
      part.lastIndexOf('\n'),
      Math.max(part.lastIndexOf('. '), part.lastIndexOf('! '), part.lastIndexOf('? '), part.lastIndexOf('。')) + 1,
      part.lastIndexOf(' '),
    ].find(at => at > room / 2) ?? (/[\uD800-\uDBFF]$/.test(part) ? room - 1 : room)
    let piece = rest.slice(0, cut).trimEnd()
    rest = rest.slice(cut).replace(/^\s*\n|^ +/, '')
    const fences = piece.match(FENCE) ?? []
    if (fences.length % 2 === 1) {
      piece += '\n```'
      rest = `${fences.at(-1) ?? '```'}\n${rest}`
    }
    pieces.push(piece)
  }
  if (rest !== '') pieces.push(rest)
  return pieces
}

/** Send the pieces in order and stop at the first that fails. */
export async function sendPieces<T>(text: string, limit: number, isSent: (result: T) => boolean, send: (piece: string) => Promise<T>): Promise<T> {
  const pieces = splitMessage(text, limit)
  let result = await send(pieces.shift() ?? '')
  for (const piece of pieces) {
    if (!isSent(result)) break
    result = await send(piece)
  }
  return result
}
