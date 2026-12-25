import { describe, expect, it } from 'vitest'
import { effectOf, effectOfLink, isOnTheWay, isUnclear, showsPrice, stricter, type Effect } from '../src/effects.ts'

/** What stands on buttons in English, Vietnamese and Chinese, and what a press on them does to others. */
const BUTTONS: readonly (readonly [Effect | undefined, readonly string[]])[] = [
  ['money', ['Buy now', 'Pay $12.00', 'Place order', 'Submit order', 'Confirm booking', 'Complete purchase', 'Book now', 'Start your free 30-day trial', 'Get Prime', 'Finish booking', 'Book hotel', 'Upgrade', 'Book', 'Start free trial', 'Subscribe now', 'Donate', 'Send money', 'Add payment method', 'Make payment', 'Sell', 'Accept offer', 'Confirm and book', 'Book appointment', 'Reserve a table', 'Termin buchen',
    'Mua', 'Mua ngay', 'ĐẶT HÀNG', 'Đặt phòng', 'Thanh toán', 'Chuyển tiền', '立即购买', '提交订单', '确认付款', '立即预订', '充值', '確認訂單', '立即预约', 'Đặt lịch']],
  ['accounts', ['Sign up', 'Register', 'Create account', 'Create your free account', 'Join now', 'Continue with Google', 'Agree and continue', 'Accept terms', 'Authorize app', 'Delete my account', 'Close account', 'Change password',
    'Đăng ký', 'Tạo tài khoản', 'Đăng nhập bằng Google', 'Tôi đồng ý', '注册', '免费注册', '创建账号', '同意并继续', '微信登录', '註冊', 'Allow access', 'I accept', 'Continue as Sam', 'Install', '授权', '允许', 'Chấp nhận']],
  ['messages', ['Send', 'Send message', 'Post', 'Reply', 'Add a comment', 'Publish', 'Share', 'Submit', 'Submit and view results', 'Follow', 'Apply now', 'Upload', 'Delete', 'Delete and close', 'Cancel booking', 'Subscribe', 'Unsubscribe', 'Approve', 'Cancel subscription and close', 'Close issue', 'View and send', 'Message driver', 'Confirm UberX', 'Remove member', 'Confirm', 'Confirm merge', 'Merge pull request', 'Create', 'Create event', 'Schedule event', 'Accept invitation', 'Bestätigen',
    'Gửi', 'Gửi tin nhắn', 'Đăng', 'Đăng bài', 'Trả lời', 'Chia sẻ', 'Xóa', '发送', '发布', '提交', '回复', '发表评论', '删除', '發送', '确认', '完成', 'Xác nhận', 'Hoàn tất']],
  [undefined, ['Search', 'Next', 'Back', 'Continue', 'Close', 'Cancel', 'OK', 'Menu', 'Show more', 'Learn more', 'Filter', 'Apply filters', 'Remove filter', 'Add to list', 'Add to cart', 'My orders', 'Sign in', 'Sign in with password', 'Log in', 'Sign out', 'Accept all cookies', 'Accept all', 'Done', 'Schedule', 'Merge cells', 'Checkout', 'Apply', 'Remove', 'Book club', 'Show comments', 'More posts', '去结算', 'Agree to cookies',
    'Tìm kiếm', 'Tiếp theo', 'Quay lại', 'Xem thêm', 'Thêm vào danh sách', 'Thêm vào giỏ hàng', 'Đăng nhập', 'Đăng xuất', '搜索', '下一步', '返回', '查看更多', '加入清单', '加入购物车', '登录', '取消']],
]

describe('what a button does to others', () => {
  it.each(BUTTONS)('%s', (effect, words) => {
    for (const word of words) expect(effectOf(word), word).toBe(effect)
  })

  it('takes a form that only looks something up for harmless, but never one that costs money or opens an account', () => {
    expect([effectOf('Submit', true), effectOf('Send', true)]).toEqual([undefined, undefined])
    expect([effectOf('Buy now', true), effectOf('Create account', true)]).toEqual(['money', 'accounts'])
  })

  it('takes a link for a way to another page, unless it says that it does something by itself', () => {
    for (const words of ['Get started', 'Sign up', 'Book now', 'How to buy', 'Buy now', 'How to delete an account', 'Share your idea', 'Post', '立即购买', 'Đăng ký']) expect(effectOfLink(words), words).toBeUndefined()
    for (const [words, effect] of [['Unsubscribe', 'messages'], ['Yes, delete it', 'messages'], ['Confirm', 'messages'], ['Cancel order', 'messages'], ['Continue with Google', 'accounts'], ['Pay now', 'money'], ['Pay $20', 'money'], ['Place order', 'money'], ['Accept terms', 'accounts'], ['Xác nhận', 'messages'], ['删除', 'messages']] as const) expect(effectOfLink(words), words).toBe(effect)
  })

  it('knows the words for one step on the way', () => {
    for (const words of ['Next', 'Continue', ' Continue › ', 'Add to cart', 'Add to cart – $29.99', 'Checkout', 'Apply coupon', 'Search', 'Tiếp tục', '下一步', 'Weiter', '去结算']) expect(isOnTheWay(words), words).toBe(true)
    for (const words of ['Continue and pay', 'Next: pay', 'Continue with Google', 'Go', 'Submit', '']) expect(isOnTheWay(words), words).toBe(false)
  })

  it('knows which words leave open what comes of it, and where money is in play', () => {
    expect(['Confirm UberX', 'Finish', '确认', 'Hoàn tất', 'Accept offer'].map(isUnclear)).toEqual([true, true, true, true, true])
    expect(['Send', 'Message driver', 'Delete', 'Buy now'].map(isUnclear)).toEqual([false, false, false, false])
    expect(['Total: $12', '19,90 €', '120.000 đ', '¥88', 'USD 40'].map(showsPrice)).toEqual([true, true, true, true, true])
    expect(['12 teapots', 'The $ sign', 'Room 40'].map(showsPrice)).toEqual([false, false, false])
  })

  it('goes by what weighs more, whoever says it', () => {
    expect([stricter('messages', 'money'), stricter('money', undefined), stricter(undefined, 'accounts'), stricter('accounts', 'messages'), stricter(undefined, undefined)]).toEqual(['money', 'money', 'accounts', 'accounts', undefined])
  })
})
