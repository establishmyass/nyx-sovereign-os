/**
 * Tells from the words on a button what a press on it does to others: sends something in the owner's name, opens an
 * account, or costs money. Together with what the model says itself, that decides whether the owner is asked.
 * @module @nyx-os/browser/effects
 */

export type Effect = 'messages' | 'accounts' | 'money'

const MONEY = /\b(?:buy|pay|purchase|(?:place|submit|send|confirm|complete) (?:your |my |the )?(?:order|purchase|booking|reservation|payment)|order (?:now|and pay)|(?:confirm|accept|continue|agree) (?:and|&) (?:pay|book|buy|order|purchase)|make (?:a |your |the )?payment|(?:book|reserve|schedule) (?:an? |your |my |the )?(?:appointment|table|room|seat|flight|ticket|stay|trip|visit|class|session|consultation)s?|sell(?! (?:on|with))|(?:send|transfer) (?:money|funds|[$€£¥]?\d)|withdraw|finali[sz]e|(?:raise|increase|make|accept) (?:your |my |an? |this |the )?(?:bid|offer)|top ?up|check ?out|subscribe (?:now|for)|start (?:your |my )?(?:free )?trial|book (?:now|it|this)|reserve (?:now|this)|donate|upgrade (?:now|to)|place (?:a |your )?bid|add (?:funds|credit|card|payment)|renew)\b|^(?:order|book|reserve|bid|mua)$|[$€£¥]\s?\d.*\b(?:now|order|pay)\b|kaufen|bezahlen|termin buchen|zahlungspflichtig|bestellen|buchen|comprar|pagar|reservar|acheter|payer|commander|réserver|acquista|paga ora|購買|购买|支付|付款|下单|下單|结算|結算|订阅|訂閱|预订|預訂|预约|預約|(?:提交|确认|確認|送出)(?:订单|訂單)|充值|转账|轉帳|đặt (?:hàng|phòng|vé|chỗ|bàn|cọc|lịch|hẹn)|thanh toán|mua (?:ngay|hàng)|nạp tiền|chuyển (?:tiền|khoản)/i
const ACCOUNTS = /\b(?:sign up|signup|register|create (?:an? |your |my |new |free )*account|join (?:now|free|us|for)|get started|open (?:an? )?account|(?:continue|sign ?in|sign ?up|log ?in) with (?!email|password)|authori[sz]e|grant|i agree|agree (?:and|&|to)|accept (?:the |our |all )?(?:terms|conditions|and continue)|(?:delete|close) (?:my |your |the )?account|(?:change|reset|forgot(?:ten)?|recover|(?:set|save|create)(?: a| your| my)?(?: new)?) (?:your |my |the )?password|two.?(?:step|factor)|2fa|transfer ownership|make (?:it |this )?public)\b|^allow$|registrieren|konto erstellen|crear (?:una )?cuenta|créer (?:un )?compte|s'inscrire|注册|註冊|(?:创建|創建|建立|注销)(?:账号|账户|帳號|帳戶)|同意并|同意並|(?:google|apple|facebook|微信) ?(?:登录|登入)|đăng ký|tạo tài khoản|(?:tiếp tục với|đăng nhập (?:bằng|với)) (?!email|mật khẩu)|tôi đồng ý|đồng ý và/i
const MESSAGES = /\b(?:send|post|publish|tweet|repost|retweet|reply|comment|share|submit|upload|apply(?: now)?|invite|message|request|report|vote|rsvp|follow|unfollow|subscribe|unsubscribe|like|connect|save changes|update (?:profile|listing)|delete|remove|transfer|cancel (?:my |your |the )?(?:order|booking|subscription|reservation|appointment|membership|plan)|approve|(?:squash and |rebase and )?merge (?:pull request|request|branch|changes|now)|confirm(?! (?:password|email|your (?:password|email)))|accept (?:the |this )?(?:offer|invitation|request|changes|suggestion)|(?:schedule|book) (?:an? |the |your )?(?:event|meeting|call|send|post|message|email|visit|delivery|pickup)|sign (?:and|&) \w+)\b|^(?:yes|finish|agree|create|merge|sign)$|^(?:create|schedule|add) (?:an? |the |new )*(?:event|issue|post|listing|ticket|repository|repo|pull request|meeting|page|group|topic|poll|ad|campaign)\b|bestätigen|senden|veröffentlichen|absenden|kommentieren|teilen|enviar|publicar|responder|compartir|envoyer|publier|répondre|partager|invia|发送|發送|发布|發佈|发表|發表|提交|回复|回覆|评论|評論|分享|删除|刪除|关注|關注|gửi|^đăng$|đăng bài|trả lời|bình luận|chia sẻ|theo dõi|xóa|xoá|xác nhận|hoàn tất|đồng ý|duyệt|确认|確認|完成|同意|批准/i
/** Only one step on the way, and the last one says what it does. */
const ON_THE_WAY = /^(?:next(?: step)?|continue|proceed|weiter|siguiente|continuar|suivant|continuer|avanti|继续|繼續|下一步|tiếp(?: tục| theo)?|(?:add|move) to (?:your |my |the )?(?:cart|basket|bag|trolley)|in den warenkorb|añadir al carrito|ajouter au panier|加入购物车|加入購物車|thêm vào giỏ(?: hàng)?)\W*$/i
/** What a link to another page may do by itself, when these words begin it. The others only lead to a page about it. */
const DOES_BY_LINK = /^\W*(?:yes,? )?(?:unsubscribe|delete|remove|confirm|cancel|approve|accept|decline|authori[sz]e|allow|place|pay (?:now|[$€£¥]?\d)|complete|(?:continue|sign ?in|sign ?up|log ?in|register) with|xóa|xoá|xác nhận|hủy|huỷ|(?:tiếp tục|đăng nhập|đăng ký) (?:với|bằng)|删除|刪除|确认|確認|取消|同意|(?:google|apple|facebook|微信) ?(?:登录|登入))/i
/** Only for this browser and this visit, and it reaches nobody. */
const HARMLESS = /\bcookies?\b|\b(?:search|filter|sort|apply filters?|show|view|see|open|close|back|next|previous|menu|more|less|copy link|report (?:view|page)|shopping (?:cart|bag)|remove filters?|clear)\b/i

/** What the words on a button say. `isSearch` for a form that only looks something up. */
export function effectOf(words: string, isSearch = false): Effect | undefined {
  if (MONEY.test(words)) return 'money'
  if (ACCOUNTS.test(words) && !/\bcookies?\b/i.test(words)) return 'accounts'
  if (isSearch || (HARMLESS.test(words) && !/\b(?:send|post|publish|submit|share|reply|comment|invite|transfer|delete)\b/i.test(words))) return undefined
  return MESSAGES.test(words) ? 'messages' : undefined
}

/** Whether these words only lead to the next step of something. */
export const isOnTheWay = (words: string): boolean => ON_THE_WAY.test(words.trim())
/** The same for a link that leads to another page. */
export const effectOfLink = (words: string): Effect | undefined => DOES_BY_LINK.test(words) ? effectOf(words) : undefined

const ORDER: readonly (Effect | undefined)[] = [undefined, 'messages', 'accounts', 'money']
/** The one that weighs more. */
export const stricter = (a: Effect | undefined, b: Effect | undefined): Effect | undefined => ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b
