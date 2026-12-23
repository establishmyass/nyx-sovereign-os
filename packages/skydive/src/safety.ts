/**
 * 2-stage Sentinel safety gate for Skydive GUI actions: blocks secret typing and
 * catastrophic commands, and holds high-risk financial/password/delete/send windows
 * for explicit human confirmation even in `turbo` mode.
 * @module @nyx-os/skydive/safety
 */

import { detectEmbeddedSecret } from '@nyx-os/memory'
import { matchCatastrophicBlock } from '@nyx-os/sentinel'
import type { SkydiveGuiActionKind, SkydiveSafetyVerdict } from './types.ts'

const SENSITIVE_WINDOW_PATTERN = new RegExp(
  '1password|bitwarden|keychain|keepass|lastpass|bank|chase|paypal|stripe|'
  + 'wallet|metamask|binance|coinbase|checkout|billing|payment|transfer|wire|'
  + 'settings|security|credential|token|银行|支付|转账|密码|钱包|结算|密钥',
  'i',
)

const DESTRUCTIVE_OR_SEND_PATTERN = new RegExp(
  '\\b(delete|remove|erase|trash|format|drop|wipe|send|submit|publish|post|'
  + 'confirm order|pay now|buy now|transfer|unsubscribe|revoke)\\b|'
  + '删除|清空|卸载|发送|发布|提交|确认订单|立即支付|转账|撤销',
  'i',
)

const RISKY_HOTKEY_PATTERN = /(?:ctrl|cmd|meta|super)\+(?:shift\+)?(?:delete|backspace|q|w|enter)/i

/**
 * Evaluate risk tier and confirmation requirement for one proposed GUI action.
 * @param input - action kind, optional typed text/hotkey, window title, and target label.
 * @returns {@link SkydiveSafetyVerdict}.
 */
export function assessSkydiveActionSafety(input: {
  readonly action: SkydiveGuiActionKind
  readonly text?: string
  readonly hotkey?: string
  readonly windowTitle?: string
  readonly targetLabel?: string
}): SkydiveSafetyVerdict {
  const typedText = input.text ?? ''
  if (input.action === 'type' && typedText.length > 0) {
    const secretHit = detectEmbeddedSecret(typedText)
    if (secretHit !== undefined) {
      return {
        risk: 'blocked',
        requiresConfirmation: true,
        reason: `Sentinel blocked typing plaintext credential (${secretHit}).`,
      }
    }
    const catastrophic = matchCatastrophicBlock('bash', typedText)
    if (catastrophic !== undefined) {
      return {
        risk: 'blocked',
        requiresConfirmation: true,
        reason: `Sentinel blocked catastrophic command text: ${catastrophic}`,
      }
    }
  }

  const windowTitle = input.windowTitle ?? ''
  const targetLabel = input.targetLabel ?? ''
  const combined = `${windowTitle} ${targetLabel}`.trim()

  if (SENSITIVE_WINDOW_PATTERN.test(windowTitle)) {
    return {
      risk: 'high',
      requiresConfirmation: true,
      reason: `Sensitive window boundary ("${windowTitle.slice(0, 48)}") requires explicit confirmation.`,
    }
  }
  if (
    (input.action === 'click' || input.action === 'double_click' || input.action === 'hotkey')
    && DESTRUCTIVE_OR_SEND_PATTERN.test(combined)
  ) {
    return {
      risk: 'high',
      requiresConfirmation: true,
      reason: `Irreversible or outbound target ("${targetLabel.slice(0, 48)}") requires explicit confirmation.`,
    }
  }
  if (input.action === 'hotkey' && RISKY_HOTKEY_PATTERN.test(input.hotkey ?? '')) {
    return {
      risk: 'high',
      requiresConfirmation: true,
      reason: `High-impact hotkey ("${input.hotkey ?? ''}") requires explicit confirmation.`,
    }
  }
  if (input.action === 'type' || input.action === 'drag' || input.action === 'hotkey') {
    return {
      risk: 'medium',
      requiresConfirmation: false,
      reason: `Interactive ${input.action} action.`,
    }
  }
  return {
    risk: 'low',
    requiresConfirmation: false,
    reason: `Low-risk ${input.action} navigation.`,
  }
}
