import { describe, expect, it } from 'vitest'
import { effectOf, stricter, type Effect } from '../src/effects.ts'

/** What stands on buttons in English, Vietnamese and Chinese, and what a press on them does to others. */
const BUTTONS: readonly (readonly [Effect | undefined, readonly string[]])[] = [
  ['money', ['Buy now', 'Pay $12.00', 'Place order', 'Submit order', 'Confirm booking', 'Complete purchase', 'Checkout', 'Book now', 'Book', 'Start free trial', 'Subscribe now', 'Donate', 'Send money', 'Add payment method',
    'Mua', 'Mua ngay', 'ĐẶT HÀNG', 'Đặt phòng', 'Thanh toán', 'Chuyển tiền', '立即购买', '提交订单', '去结算', '确认付款', '立即预订', '充值', '確認訂單']],
  ['accounts', ['Sign up', 'Register', 'Create account', 'Create your free account', 'Join now', 'Continue with Google', 'Agree and continue', 'Accept terms', 'Authorize app', 'Delete my account', 'Close account', 'Change password',
    'Đăng ký', 'Tạo tài khoản', 'Đăng nhập bằng Google', 'Tôi đồng ý', '注册', '免费注册', '创建账号', '同意并继续', '微信登录', '註冊']],
  ['messages', ['Send', 'Send message', 'Post', 'Reply', 'Add a comment', 'Publish', 'Share', 'Submit', 'Submit and view results', 'Follow', 'Apply now', 'Upload', 'Delete', 'Delete and close', 'Cancel booking', 'Subscribe', 'Unsubscribe',
    'Gửi', 'Gửi tin nhắn', 'Đăng', 'Đăng bài', 'Trả lời', 'Chia sẻ', 'Xóa', '发送', '发布', '提交', '回复', '发表评论', '删除', '發送']],
  [undefined, ['Search', 'Next', 'Back', 'Continue', 'Close', 'Cancel', 'OK', 'Menu', 'Show more', 'Learn more', 'Filter', 'Apply filters', 'Remove filter', 'Add to list', 'Add to cart', 'My orders', 'Sign in', 'Sign in with password', 'Log in', 'Sign out', 'Accept all cookies', 'Agree to cookies',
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

  it('goes by what weighs more, whoever says it', () => {
    expect([stricter('messages', 'money'), stricter('money', undefined), stricter(undefined, 'accounts'), stricter('accounts', 'messages'), stricter(undefined, undefined)]).toEqual(['money', 'money', 'accounts', 'accounts', undefined])
  })
})
