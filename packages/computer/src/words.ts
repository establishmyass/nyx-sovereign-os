/**
 * Tells from what stands on a thing, and from the keys that are pressed, what a step may do to others. In an app of any
 * kind nobody can be sure. So whatever says nothing, or could be anything, counts as something to ask about.
 * @module @nyx-os/computer/words
 */

import { effectOf, namesPrice, stricter, type Effect } from '@nyx-os/browser'

/** These move around, mark or look, and end nothing. A single sign isn't among them, because it writes. */
const QUIET_KEYS = /^(?:(?:(?:shift|ctrl|control|meta|cmd|command|alt|option)\+)*(?:arrow ?)?(?:up|down|left|right)|(?:shift\+)?(?:tab|home|end|page ?up|page ?down)|esc(?:ape)?|(?:ctrl|control|meta|cmd|command)\+(?:shift\+)?(?:a|b|c|f|i|z|home|end))$/i
/** Moving a word further is quiet, and so is this. But Alt with an arrow goes back in some apps, and nothing worse. */
export const isQuietKey = (keys: string): boolean => QUIET_KEYS.test(keys.trim())

const FIELD = /field|text|edit|input|area|search|combo|document|cell|spin|canvas|terminal/i
export const isField = (kind: string): boolean => FIELD.test(kind) && !/button|label|static/i.test(kind)

const SIGNS_IN = /\b(?:sign|log)[ -]?(?:in|on|out|off)\b|\b(?:un)?lock\b|anmelden|einloggen|abmelden|se connecter|connexion|iniciar sesión|cerrar sesión|accedi\b|entrar\b|登录|登入|登錄|登出|退出|đăng (?:nhập|xuất)/i
const SENDS = /überweis|\bcheck ?out\b|\bcall\b|\bdial\b|\bjoin\b|\bforward\b|\bsync\b|\bpush\b|\brun\b|\bexecute\b|\berase\b|\bformat\b|\bempty\b|\btrash\b|\buninstall\b|\breset\b|\brestart\b|\bshut ?down\b|\bquit\b|\breplace\b|\boverwrite\b|\bdiscard\b|don.?t save|löschen|supprimer|eliminar|borrar|送信|購入|注文|予約|支払|振込|投稿|公開|削除|呼叫|拨打|撥打|清空|重置|卸载|解除安裝/i
/** They end something without saying what. */
const SAYS_NOTHING = /^(?:ok(?:ay)?|done|yes|no|go|start|open|continue|next|apply|submit|confirm|enable|disable|install|update|allow\b.*|always\b.*|trust\b.*|accept\b.*|agree\b.*|paste\b.*|(?:push )?button|item|image|icon|link|menu item|好|确定|確定|是|否|继续|繼續|打开|打開|weiter|ja|nein|oui|non|sí|aceptar|fertig|öffnen|erlauben|zulassen|einfügen|coller|pegar|粘贴|貼上)$/i
/** Letters that these lists know nothing of. */
const OTHER_LETTERS = /[^\p{Script=Latin}\p{Script=Han}\P{L}]/u

/** The words as somebody reads them: without signs that nobody sees, letters that only look different, and names that a program gave. */
export const plain = (name: string): string => name.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/^(?:btn|cmd|lbl|button)[ _-]+/i, '').replace(/[_\s]+/g, ' ').trim()

export function effectHere(name: string): Effect | undefined {
  const words = plain(name)
  return stricter(effectOf(words), stricter(namesPrice(words) ? 'money' : undefined, SIGNS_IN.test(words) ? 'accounts' : SENDS.test(words) ? 'messages' : undefined))
}

/** Whether nobody can tell from this what a press does. */
export function saysNothing(name: string): boolean {
  const words = plain(name)
  return !/\p{L}/u.test(words) || OTHER_LETTERS.test(words) || SAYS_NOTHING.test(words)
}
