/**
 * What each chat app needs from the owner. The form in the app and the check of what they typed both follow this.
 * @module @nyx-os/channels/chat-apps
 */

import type { InboundChatChannel } from './access.ts'
import { ChatProblem } from './chat.ts'
import { digitsOf } from './twilio.ts'
import { oneBotAddress } from './onebot.ts'
import { FEISHU_API, LARK_API } from './feishu.ts'

export interface ChatAppField {
  readonly setting: string
  /** A key goes to the vault, and she never reads it. Anything else, such as her own number, she may know. */
  readonly isKey?: boolean
  /** There is a usual one, so it may stay away. */
  readonly isOptional?: boolean
  /** What is kept of what the owner typed. It throws when that can't be right. */
  readonly read?: (typed: string) => string
}

export interface ChatAppPlan {
  readonly name: string
  readonly fields: Readonly<Record<string, ChatAppField>>
  /** The setting with the accounts that she answers. */
  readonly accounts: string
  /** The setting with other people that she may write to. They are no owners, so what they send is only kept. */
  readonly people?: string
  /** An account as it is compared, or nothing when it can't be one. */
  readonly readAccount: (typed: string) => string | undefined
  /** How an account looks there. */
  readonly accountWords: string
  /** The app brings its messages to this path of her address, so she needs one with https. */
  readonly path?: string
}

const numbers = (typed: string): string | undefined => /^\d{3,25}$/.test(typed) ? typed : undefined
/** Only with + or 00 in front. A number without its country is somebody else's in another one, and she would write to them. */
function phone(typed: string): string | undefined {
  const digits = digitsOf(typed.replace(/^00/, '').replace('(0)', ''))
  return /^(?:\+|00)[\d ()./-]+$/.test(typed) && /^[1-9]\d{6,14}$/.test(digits) ? digits : undefined
}
const like = (pattern: RegExp) => (typed: string): string | undefined => pattern.test(typed) ? typed : undefined
const must = (pattern: RegExp, words: string) => (typed: string): string => { if (!pattern.test(typed)) throw new ChatProblem(words); return typed }
const ID_WORDS = 'An ID has only digits. Put commas between more than one.'
const PHONE_WORDS = 'Write each number with its country code, such as +1 555 010 0199. Put commas between more than one.'

export const CHAT_APPS: Readonly<Record<InboundChatChannel, ChatAppPlan>> = {
  telegram: {
    name: 'Telegram', accounts: 'TELEGRAM_ALLOWED_USER_IDS', readAccount: numbers, accountWords: ID_WORDS,
    fields: { token: { setting: 'TELEGRAM_BOT_TOKEN', isKey: true, read: must(/^\d+:[\w-]{20,}$/, 'That is not a token from @BotFather. It looks like 123456:ABC and is longer.') } },
  },
  discord: { name: 'Discord', accounts: 'DISCORD_ALLOWED_USER_IDS', readAccount: numbers, accountWords: ID_WORDS, fields: { token: { setting: 'DISCORD_BOT_TOKEN', isKey: true } } },
  slack: {
    name: 'Slack', accounts: 'SLACK_ALLOWED_USER_IDS', readAccount: like(/^[UW][A-Z0-9]{4,20}$/), accountWords: 'A member ID begins with U, such as U012AB3CD. Put commas between more than one.', path: '/webhooks/slack',
    fields: { token: { setting: 'SLACK_BOT_TOKEN', isKey: true }, secret: { setting: 'SLACK_SIGNING_SECRET', isKey: true } },
  },
  whatsapp: {
    name: 'WhatsApp', accounts: 'WHATSAPP_ALLOWED_PHONES', readAccount: phone, accountWords: PHONE_WORDS, path: '/webhooks/whatsapp',
    fields: {
      phoneId: { setting: 'WHATSAPP_PHONE_NUMBER_ID', read: must(/^\d{5,25}$/, 'The ID of the phone number has only digits.') },
      token: { setting: 'WHATSAPP_ACCESS_TOKEN', isKey: true }, secret: { setting: 'WHATSAPP_APP_SECRET', isKey: true },
    },
  },
  feishu: {
    name: 'Feishu', accounts: 'FEISHU_ALLOWED_USER_IDS', readAccount: like(/^[\w-]{4,80}$/), accountWords: 'An ID begins with ou_, on_ or is the user ID. Put commas between more than one.',
    fields: {
      appId: { setting: 'FEISHU_APP_ID', read: must(/^cli_\w{8,40}$/, 'An App ID begins with cli_.') }, secret: { setting: 'FEISHU_APP_SECRET', isKey: true },
      server: { setting: 'FEISHU_API_URL', isOptional: true, read: typed => typed === 'lark' ? LARK_API : FEISHU_API },
    },
  },
  qq: {
    name: 'QQ', accounts: 'QQ_ALLOWED_USER_IDS', readAccount: like(/^\d{5,12}$/), accountWords: 'A QQ number has only digits. Put commas between more than one.',
    fields: {
      server: { setting: 'ONEBOT_URL', read: (typed) => { const address = oneBotAddress(typed); if (address === undefined) throw new ChatProblem('Write the address of the server, such as ws://192.168.1.5:3001.'); return address } },
      token: { setting: 'ONEBOT_ACCESS_TOKEN', isKey: true },
    },
  },
  sms: {
    name: 'SMS', accounts: 'SMS_ALLOWED_PHONES', people: 'SMS_PEOPLE', readAccount: phone, accountWords: PHONE_WORDS, path: '/webhooks/sms',
    fields: {
      sid: { setting: 'TWILIO_ACCOUNT_SID', read: must(/^AC[0-9a-f]{32}$/i, 'An Account SID begins with AC and has 34 characters.') }, token: { setting: 'TWILIO_AUTH_TOKEN', isKey: true },
      number: { setting: 'TWILIO_FROM_NUMBER', read: (typed) => { const digits = phone(typed); if (digits === undefined) throw new ChatProblem('Write the number with its country code, such as +1 555 010 0199.'); return `+${digits}` } },
    },
  },
}

/** The accounts in what the owner typed. None is fine: they can write to her first, and allow the account that shows up then. */
export function readAccounts({ readAccount, accountWords }: ChatAppPlan, typed: string): string[] {
  const accounts = typed.split(readAccount === phone ? /[,;\n]+/ : /[\s,;]+/).map(item => item.trim()).filter(Boolean).map(readAccount)
  if (accounts.includes(undefined)) throw new ChatProblem(accountWords)
  return [...new Set(accounts as string[])]
}
