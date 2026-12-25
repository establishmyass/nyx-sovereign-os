/**
 * What this package lets her do: mail and calendars, services with a key, plugins, and tools of her own.
 * @module @nyx-os/forge/abilities
 */

import type { Ability, Slot } from '@nyx-os/kernel'
import type { MailWay } from '@nyx-os/slots'

export const forgeAbilities = ({ ways, hasOwnTools }: { readonly ways: Slot<MailWay>, readonly hasOwnTools: () => boolean }): readonly Ability[] => [
  { id: 'mail', order: 40, name: 'Mail and calendar', about: 'Reads and sorts your mail, writes answers, and looks after your calendar.', tools: /^(?:mail_|calendar_|email_)/, slots: [ways] },
  {
    id: 'services', order: 55, name: 'Services with a key', about: 'Uses Google Drive, GitHub, Notion, Linear and X with a key of yours.', tools: /^connector_/,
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
  { id: 'plugins', order: 110, name: 'Plugins', about: 'Uses the tools of other services that you connected.', tools: /^mcp_/ },
  { id: 'own-tools', order: 120, name: 'Tools that she makes herself', about: 'Makes a small tool for something that she needs again and again.', tools: /^(?:forge_|custom_)/, startsOff: true, isInUse: hasOwnTools },
]
