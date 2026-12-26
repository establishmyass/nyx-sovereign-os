/**
 * What this package lets her do: mail and calendars, services with a key, plugins, and tools of her own.
 * @module @nyx-os/forge/abilities
 */

import type { Ability, Slot } from '@nyx-os/kernel'
import type { MailWay } from '@nyx-os/slots'

export const forgeAbilities = ({ ways, hasOwnTools, pluginNames, ownToolNames }: { readonly ways: Slot<MailWay>, readonly hasOwnTools: () => boolean, readonly pluginNames: () => string, readonly ownToolNames: () => string }): readonly Ability[] => [
  { id: 'mail', order: 40, name: 'Mail and calendar', about: 'Reads and sorts your mail, writes answers, and looks after your calendar.', tools: /^(?:mail_|calendar_|email_)/, slots: [ways], words: /\b(?:e-?mails?|mails?|mailbox|inbox|newsletters?|unread|calendars?|appointments?|meetings?|events?|invit\w+|my (?:day|week)|free on|busy)\b|邮件|邮箱|收件|来信|日历|日程|行程|会议|约会|活动/ },
  {
    id: 'services', order: 55, name: 'Services with a key', about: 'Uses Google Drive, GitHub, Notion, Linear and X with a key of yours.', tools: /^connector_/, words: /\b(?:github|notion|linear|google drive|tweets?|pull requests?|issues?)\b/,
    keys: [
      { name: 'GOOGLE_OAUTH_ACCESS_TOKEN', label: 'Google: access token' },
      { name: 'GOOGLE_OAUTH_REFRESH_TOKEN', label: 'Google: lasting token' },
      { name: 'GOOGLE_CLIENT_ID', label: 'Google: ID of your app' },
      { name: 'GOOGLE_CLIENT_SECRET', label: 'Google: secret of your app' },
      { name: 'GITHUB_TOKEN', label: 'GitHub' },
      { name: 'NOTION_API_KEY', label: 'Notion' },
      { name: 'LINEAR_API_KEY', label: 'Linear' },
      { name: 'X_BEARER_TOKEN', label: 'X' },
    ],
  },
  { id: 'plugins', order: 110, name: 'Plugins', about: 'Uses the tools of other services that you connected.', tools: /^mcp_/, words: /\b(?:plugins?|mcp)\b|插件/, now: pluginNames },
  { id: 'own-tools', order: 120, name: 'Tools that she makes herself', about: 'Makes a small tool for something that she needs again and again.', tools: /^(?:forge_|custom_)/, startsOff: true, isInUse: hasOwnTools, words: /\b(?:make|build|own) (?:a |your |yourself a )?tools?\b|做个工具|自己的工具/, now: ownToolNames },
]
