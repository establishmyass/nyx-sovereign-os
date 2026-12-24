/**
 * Telegram shows Markdown signs as they are. It understands a few HTML tags instead.
 * @module @nyx-os/channels/telegram-html
 */

const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Turn Markdown into the HTML that Telegram accepts. Everything that isn't known stays as plain text. */
export function toTelegramHtml(markdown: string): string {
  return markdown.split(/(```[\s\S]*?(?:```|$))/).map((part, index) => {
    if (index % 2 === 1) return `<pre>${escape(part.replace(/^```.*\n?/, '').replace(/\n?```$/, ''))}</pre>`
    return part.split(/(`[^`\n]+`)/).map((piece, inner) => {
      if (inner % 2 === 1) return `<code>${escape(piece.slice(1, -1))}</code>`
      return escape(piece)
        .replace(/^#{1,6}\s+(.*)$/gm, (_, title: string) => `<b>${title.replaceAll('**', '')}</b>`)
        .replace(/^(\s*)[-*]\s+/gm, '$1• ')
        .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
        .replace(/\[([^\]\n<>]+)\]\((https?:\/\/[^\s)"<>]+)\)/g, '<a href="$2">$1</a>')
    }).join('')
  }).join('')
}
