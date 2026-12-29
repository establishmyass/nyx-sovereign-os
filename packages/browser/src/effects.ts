/**
 * Tells from the words on a button what a press on it does to others: sends something in the owner's name, opens an
 * account, or costs money. Together with what the model says itself, that decides whether the owner is asked.
 * @module @nyx-os/browser/effects
 */

export type Effect = 'messages' | 'accounts' | 'money'

const MONEY = /\b(?:buy|pay|purchase|(?:place|submit|send|confirm|complete|execute) (?:a |your |my |the )?(?:order|purchase|booking|reservation|payment|trade|swap|limit order|market order|stop order|buy order|sell order)|order (?:now|and pay)|(?:confirm|accept|continue|agree) (?:and|&) (?:pay|book|buy|order|purchase|swap|stake|mint|sign)|make (?:a |your |the )?payment|(?:book|reserve|schedule) (?:an? |your |my |the )?(?:appointment|table|room|seat|flight|ticket|stay|trip|visit|class|session|consultation)s?|sell(?! (?:on|with))|(?:send|transfer) (?:money|funds|crypto|tokens?|eth|btc|sol|usdc|usdt|assets?|tx|transaction|[$€£¥]?\d)|withdraw|deposit|swap|stake|unstake|bridge(?: now| tokens?| funds?| assets?)?|mint(?: now| nft)?|burn(?: now| tokens?)?|borrow|repay|liquidate|leverage|harvest|compound|claim (?:rewards?|tokens?|airdrop|yield|funds|payout)|approve (?:token|spending|allowance|spend|erc-?20|contract|swap|usdc|usdt|eth|btc|sol)|sign (?:transaction|tx|message|typed data|order)|connect wallet|(?:add|remove) liquidity|(?:open|close|increase) (?:long|short|position|margin|leverage)|finali[sz]e|(?:raise|increase|make|accept) (?:your |my |an? |this |the )?(?:bid|offer)|top ?up|subscribe (?:now|for)|start .{0,24}trial|try .{0,20}free|get (?:prime|premium|pro|plus|gold)|(?:finish|complete|confirm|submit|finali[sz]e|request|proceed with) .{0,24}(?:order|purchase|booking|reservation|payment|transaction|check ?out|ride|trip)|proceed with (?:payment|booking|purchase)|complete (?:checkout|transaction|payment|purchase)|book (?:now|it|this)|reserve (?:now|this)|donate|upgrade (?:now|to|my|your|plan)|place (?:a |your )?bid|add (?:funds|credit|card|payment)|renew)\b|^(?:order|book|reserve|bid|mua|upgrade|donate|bridge|mint|burn)$|^book (?!clubs?\b|reviews?\b|stores?\b|shops?\b|lists?\b|details\b|covers?\b|series\b|of\b|\d)\w+|[$€£¥]\s?\d.*\b(?:now|order|pay)\b|kaufen|bezahlen|termin buchen|zahlungspflichtig|bestellen|buchen|comprar|pagar|reservar|acheter|payer|commander|réserver|acquista|paga ora|購買|购买|支付|付款|下单|下單|订阅|訂閱|预订|預訂|预约|預約|(?:提交|确认|確認|送出)(?:订单|訂單)|充值|转账|轉帳|提现|提現|提币|提幣|充币|充幣|划转|劃轉|闪兑|閃兌|兑换|兌換|质押|質押|解押|跨链|跨鏈|铸造|鑄造|领取空投|領取空投|授权代币|授權代幣|签名交易|簽名交易|开多|開多|开空|開空|平仓|平倉|买入|買入|卖出|賣出|连接钱包|連接錢包|đặt (?:hàng|phòng|vé|chỗ|bàn|cọc|lịch|hẹn)|thanh toán|mua (?:ngay|hàng)|nạp tiền|chuyển (?:tiền|khoản)/i
const ACCOUNTS = /\b(?:sign up|signup|register|create (?:an? |your |my |new |free )*account|join (?:now|free|us|for)|get started|open (?:an? )?account|(?:continue|sign ?in|sign ?up|log ?in) with (?!email|password)|authori[sz]e|grant|(?:allow|give|approve) (?:access|permission)|i (?:agree|accept)|agree (?:and|&|to)|accept (?:the |our |all )?(?:terms|conditions|and continue)|(?:delete|close) (?:my |your |the )?account|(?:change|reset|forgot(?:ten)?|recover|(?:set|save|create)(?: a| your| my)?(?: new)?) (?:your |my |the )?password|two.?(?:step|factor)|2fa|transfer ownership|make (?:it |this )?public)\b|continue as (?!(?:an? )?guest)|^allow$|^install(?: (?:and|&) \w+)?$|registrieren|konto erstellen|crear (?:una )?cuenta|créer (?:un )?compte|s'inscrire|注册|註冊|(?:创建|創建|建立|注销)(?:账号|账户|帳號|帳戶)|同意并|同意並|授权|授權|允许|允許|(?:google|apple|facebook|微信) ?(?:登录|登入)|đăng ký|tạo tài khoản|(?:tiếp tục với|đăng nhập (?:bằng|với)) (?!email|mật khẩu)|tôi đồng ý|đồng ý và|chấp nhận|cho phép/i
const MESSAGES = /\b(?:send|post|publish|tweet|repost|retweet|reply|comment|share|submit|upload|apply (?:now|for|to|with)|easy apply|send application|invite|message|request|report|vote|rsvp|follow|unfollow|subscribe|unsubscribe|like|connect|save changes|update (?:profile|listing)|delete|remove (?:friend|member|user|account|access|post|comment|listing|contact|device|app|everyone)|close (?:the |this )?(?:issue|ticket|case|pull request|poll|listing|auction|request|account)|transfer|cancel (?:my |your |the )?(?:order|booking|subscription|reservation|appointment|membership|plan)|(?:move|change|reschedule|update) (?:my |your |the |this )?(?:appointment|booking|reservation|visit|meeting|subscription|membership)|reschedule|approve|(?:squash and |rebase and )?merge (?:pull request|request|branch|changes|now)|confirm(?! (?:password|email|your (?:password|email)))|accept (?:the |this )?(?:offer|invitation|request|changes|suggestion)|(?:schedule|book) (?:an? |the |your )?(?:event|meeting|call|send|post|message|email|visit|delivery|pickup)|sign (?:and|&) \w+)\b|^(?:yes|finish|agree|create|merge|sign)$|^(?:create|schedule|add) (?:an? |the |new )*(?:event|issue|post|listing|ticket|repository|repo|pull request|meeting|page|group|topic|poll|ad|campaign)\b|bestätigen|senden|veröffentlichen|absenden|kommentieren|teilen|enviar|publicar|responder|compartir|envoyer|publier|répondre|partager|invia|发送|發送|发布|發佈|发表|發表|提交|回复|回覆|评论|評論|分享|删除|刪除|关注|關注|gửi|^đăng$|đăng bài|trả lời|bình luận|chia sẻ|theo dõi|xóa|xoá|xác nhận|hoàn tất|đồng ý|duyệt|确认|確認|完成|同意|批准/i
/** Only one step on the way, and the last one says what it does. */
const ON_THE_WAY = /^(?:next(?: step)?|continue|proceed|save (?:and|&) continue|(?:continue|check ?out) as (?:an? )?guest|guest check ?out|continue shopping|(?:next|continue|proceed|go|back|return)(?: on)?:? (?:to |with )?(?:the |your )?(?:shipping|delivery|address|payment|billing|review|check ?out|cart|basket|bag|summary|details|overview)(?: (?:method|options?|address|details|information|page|step))?|(?:use|ship to|deliver to) this address|deliver here|weiter|siguiente|continuar|suivant|continuer|avanti|继续|繼續|下一步|tiếp(?: tục| theo)?|(?:add|move) to (?:your |my |the )?(?:cart|basket|bag|trolley)|(?:go to |proceed to |continue to )?(?:secure )?check ?out|search|find|look up|show results|apply(?: (?:coupon|code|promo\w*|discount|filters?|voucher|gift card))?|去结算|去結算|结算|結算|搜索|查找|tìm(?: kiếm)?|in den warenkorb|añadir al carrito|ajouter au panier|加入购物车|加入購物車|thêm vào giỏ(?: hàng)?)\W*(?:(?:US)?[$€£¥₫]?\s?\d[\d.,]*\s?(?:[€£₫đ]|USD|EUR|VND)?)?\W*$/i
/** What a link to another page may do by itself, when these words begin it. The others only lead to a page about it. */
const DOES_BY_LINK = /^\W*(?:yes,? )?(?:unsubscribe|delete|remove|confirm|cancel|approve|accept|decline|authori[sz]e|allow|place|pay (?:now|[$€£¥]?\d)|complete|(?:continue|sign ?in|sign ?up|log ?in|register) with|xóa|xoá|xác nhận|hủy|huỷ|(?:tiếp tục|đăng nhập|đăng ký) (?:với|bằng)|删除|刪除|确认|確認|取消|同意|(?:google|apple|facebook|微信) ?(?:登录|登入))/i
/** Only for this browser and this visit, and it reaches nobody. */
const HARMLESS = /\bcookies?\b|^\W*(?:search|find|filter|sort|apply filters?|show|view|see|open|close(?! (?:the |this )?(?:issue|ticket|case|pull|poll|listing|auction|request|account))|back|next|previous|menu|more|less|copy link|shopping (?:cart|bag)|remove filters?|clear|learn|read)\b/i
/** After one of these, something else happens too: "View and send". */
const ALSO = /(?:\band\b|&|,|\+|\bund\b|\by\b|\bet\b|并|並|\bvà\b)/i
/** They end something, but don't say what. Where the page shows a price, that may be what it costs. */
const UNCLEAR = /\b(?:confirm|request|finish|complete|finali[sz]e|proceed with|accept)\b|^(?:yes|agree|create|sign)$|bestätigen|确认|確認|完成|同意|xác nhận|hoàn tất|đồng ý/i

/** What the words on a button say. `isSearch` for a form that only looks something up. */
export function effectOf(words: string, isSearch = false): Effect | undefined {
  if (MONEY.test(words)) return 'money'
  if (ACCOUNTS.test(words) && !/\bcookies?\b/i.test(words)) return 'accounts'
  if (isSearch || /\bcookies?\b/i.test(words) || (HARMLESS.test(words) && !(ALSO.test(words) && MESSAGES.test(words)))) return undefined
  return MESSAGES.test(words) ? 'messages' : undefined
}

/** Whether the words leave open what comes of it, so that a yes to one such step says nothing about the next. */
export const isUnclear = (words: string): boolean => UNCLEAR.test(words) && !/\bcomplete (?:guide|list|collection|set|series|stor(?:y|ies)|works|courses?|overview|history|edition)\b/i.test(words) && !/\bcookies?\b/i.test(words) && !(HARMLESS.test(words) && !ALSO.test(words))
/** A range to filter by, or a day in a calendar with its fare. */
const NO_PRICE = /^\W*(?:under|over|from|up to|below|above|less|more|dưới|trên|từ)\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun)(?:\w*day|uary|ch|il|e|y|ust|t|tember|ober|ember)?\b|\d月/i
/** An amount of money on the button itself, as in "Rent $3.99". A whole card about something for sale has more words. */
export const namesPrice = (words: string): boolean => showsPrice(words) && !isOnTheWay(words) && !(HARMLESS.test(words) && !ALSO.test(words)) && !NO_PRICE.test(words) && words.length < 45 && (words.replace(/[\d.,]+/g, ' ').match(/\p{L}+/gu) ?? []).length < 6
/** An amount of money in the text of a page. */
export const showsPrice = (text: string): boolean => /(?:[$€£¥₫]|\b(?:USD|EUR|GBP|CHF|JPY|CAD|AUD|HKD|SGD|CNY|RMB|BTC|ETH|SOL|USDC|USDT|BNB|XRP|MATIC|AVAX|ARB|OP))\s?\d|\d\s?(?:[€£₫元]|đ(?!\p{L})|(?:USD|EUR|GBP|CHF|JPY|CAD|AUD|HKD|SGD|CNY|RMB|VND|BTC|ETH|SOL|USDC|USDT|BNB|XRP|MATIC|AVAX|ARB|OP)\b)/u.test(text)

/** A page where one gives an app or a device access to an account, whatever stands on its buttons. */
export function givesAccess(address: string): boolean {
  const url = URL.parse(address)
  if (url === null) return false
  // At consent.google.com one chooses the cookies.
  if (/^login\.(?:microsoftonline|microsoft|live|windows)\.(?:com|net|us|cn)$/i.test(url.hostname) && /reprocess|kmsi|ppsecure|processauth|consent/i.test(url.pathname)) return true
  if (/(?:^|[/._-])consent(?:[/._-]|$)/i.test(url.pathname)) return true
  return /(?:^|[/._-])(?:oauth2?|authori[sz]e|devicelogin|deviceauth|appauthorize)(?:[/._-]|$)|\/(?:(?:login|activate|connect|link|auth|oauth)\/)?device(?:\/(?:activate|confirm\w*|usercode|code))?\/?$/i.test(`${url.hostname}${url.pathname}`)
    || (url.searchParams.has('client_id') && (url.searchParams.has('redirect_uri') || url.searchParams.has('response_type') || url.searchParams.has('scope')))
}
/** What does no harm even there. */
export const isWayOut = (words: string): boolean => /^\W*(?:cancel|back|deny|decline|no\b|not now|close|help|privacy|terms|learn more|english|language|use another|choose another|switch account|取消|拒绝|拒絕|返回|hủy|huỷ|từ chối|quay lại|abbrechen|cancelar|annuler)/i.test(words)

/** Whether these words only lead to the next step of something. */
export const isOnTheWay = (words: string): boolean => ON_THE_WAY.test(words.trim())
/** The same for a link that leads to another page. */
export const effectOfLink = (words: string): Effect | undefined => DOES_BY_LINK.test(words) ? effectOf(words) : undefined

const ORDER: readonly (Effect | undefined)[] = [undefined, 'messages', 'accounts', 'money']
/** The one that weighs more. */
export const stricter = (a: Effect | undefined, b: Effect | undefined): Effect | undefined => ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b
