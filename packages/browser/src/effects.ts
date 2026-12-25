/**
 * Tells from the words on a button what a press on it does to others: sends something in the owner's name, opens an
 * account, or costs money. Together with what the model says itself, that decides whether the owner is asked.
 * @module @nyx-os/browser/effects
 */

export type Effect = 'messages' | 'accounts' | 'money'

const MONEY = /\b(?:buy|pay|purchase|place (?:your |my |the )?order|order (?:now|and pay)|complete (?:your |my |the )?(?:order|purchase|booking)|confirm (?:and|&) pay|check ?out|subscribe (?:now|for)|start (?:your |my )?(?:free )?trial|book (?:now|it|this)|reserve (?:now|this)|donate|upgrade (?:now|to)|place (?:a |your )?bid|add (?:funds|credit|card|payment)|renew)\b|kaufen|bezahlen|zahlungspflichtig|bestellen|buchen|comprar|pagar|reservar|acheter|payer|commander|réserver|acquista|paga ora|購買|购买|支付|付款|下单|结算|订阅|预订|đặt hàng|thanh toán|mua ngay/i
const ACCOUNTS = /\b(?:sign up|signup|register|create (?:an? |your |my |new )*account|join (?:now|free|us|for)|get started|open (?:an? )?account|(?:continue|sign ?in|sign ?up|log ?in) with (?!email|password)|authori[sz]e|grant|i agree|agree (?:and|&|to)|accept (?:the |our |all )?(?:terms|conditions|and continue)|delete (?:my |your |the )?account|change password)\b|registrieren|konto erstellen|crear (?:una )?cuenta|créer (?:un )?compte|s'inscrire|注册|创建账号|创建账户|同意并|đăng ký|tạo tài khoản/i
const MESSAGES = /\b(?:send|post|publish|tweet|repost|retweet|reply|comment|share|submit|upload|apply(?: now)?|invite|message|request|report|vote|rsvp|follow|unfollow|like|connect|save changes|update (?:profile|listing)|delete|remove|cancel (?:order|booking|subscription|reservation))\b|senden|veröffentlichen|absenden|kommentieren|teilen|enviar|publicar|responder|compartir|envoyer|publier|répondre|partager|invia|发送|发布|提交|回复|评论|分享|gửi|đăng bài|bình luận|chia sẻ/i
/** Only for this browser and this visit, and it reaches nobody. */
const HARMLESS = /\bcookies?\b|\b(?:search|filter|sort|apply filters?|show|view|see|open|close|back|next|previous|menu|more|less|copy link|report (?:view|page)|shopping (?:cart|bag)|remove filters?|clear)\b/i

/** What the words on a button say. `isSearch` for a form that only looks something up. */
export function effectOf(words: string, isSearch = false): Effect | undefined {
  if (MONEY.test(words)) return 'money'
  if (ACCOUNTS.test(words) && !/\bcookies?\b/i.test(words)) return 'accounts'
  if (isSearch || (HARMLESS.test(words) && !/\b(?:send|post|publish|submit|reply|comment)\b/i.test(words))) return undefined
  return MESSAGES.test(words) ? 'messages' : undefined
}

const ORDER: readonly (Effect | undefined)[] = [undefined, 'messages', 'accounts', 'money']
/** The one that weighs more. */
export const stricter = (a: Effect | undefined, b: Effect | undefined): Effect | undefined => ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b
