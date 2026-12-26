/**
 * What Nyx asks about before she acts, grouped the way an owner thinks about it.
 * `nyx up`, `nyx ask` and every other boot through `createNyxOs` use these rules.
 * @module @nyx-os/sentinel/default-policy
 */

import type { PolicyChoice, PolicyGroup, SentinelAction, SentinelRule } from './types.ts'

/** Home Assistant domains where a wrong call is harmless and easy to undo. A scene isn't one, because it can open a lock. */
const LOW_RISK_HOME_DOMAINS = ['light', 'fan', 'media_player']

/** Four-tier autonomy preset identifiers aligned with `nyx setup` and Settings UI. */
export type AutonomyPresetId = 'ask-first' | 'approve-for-me' | 'turbo' | 'full-access'

export interface AutonomyPreset {
  readonly id: AutonomyPresetId
  readonly label: string
  readonly summary: string
  /** High-risk warning surfaced before enabling unrestricted autonomy. */
  readonly warning?: string
  /** Explicit Sentinel action overrides per policy group id. */
  readonly policy: Readonly<Record<string, SentinelAction>>
}

export const AUTONOMY_PRESETS: readonly AutonomyPreset[] = [
  {
    id: 'ask-first',
    label: 'Ask me first',
    summary: 'She asks before she runs commands, changes files, sends messages, or touches money and devices.',
    policy: {
      commands: 'ask',
      files: 'ask',
      tools: 'ask',
      messages: 'ask',
      accounts: 'ask',
      money: 'ask',
      mailbox: 'ask',
      sharing: 'ask',
      devices: 'ask',
    },
  },
  {
    id: 'approve-for-me',
    label: 'Approve for me',
    summary: 'She works in her own workspace and sorts your mail by herself. She asks before commands on the computer itself, messages, sign-ins, new tools and money.',
    policy: {
      commands: 'allow',
      files: 'ask',
      tools: 'ask',
      messages: 'ask',
      accounts: 'ask',
      money: 'ask',
      mailbox: 'allow',
      sharing: 'ask',
      devices: 'ask',
    },
  },
  {
    id: 'turbo',
    label: 'Turbo',
    summary: 'She runs commands, changes files, adds tools and sends messages by herself. She asks before money, sign-ins and your other computers.',
    policy: {
      commands: 'allow',
      files: 'allow',
      tools: 'allow',
      messages: 'allow',
      accounts: 'ask',
      money: 'ask',
      mailbox: 'allow',
      sharing: 'allow',
      devices: 'ask',
    },
  },
  {
    id: 'full-access',
    label: 'Full access',
    summary: 'She does nearly everything by herself, also sign-ins and your other computers. She asks before money, and a few dangerous commands stay blocked.',
    warning: 'She can then write to others, sign in for you and control your computers without a question.',
    policy: {
      commands: 'allow',
      files: 'allow',
      tools: 'allow',
      messages: 'allow',
      accounts: 'allow',
      money: 'ask',
      mailbox: 'allow',
      sharing: 'allow',
      devices: 'allow',
    },
  },
]

export function resolveAutonomyPreset(id: string): AutonomyPreset | undefined {
  return AUTONOMY_PRESETS.find(preset => preset.id === id)
}

export const DEFAULT_POLICY_GROUPS: readonly PolicyGroup[] = [
  {
    id: 'commands',
    label: 'Run commands on the server',
    defaultAction: 'ask',
    whenSeparate: { label: 'Run programs and change files in her workspace' },
    rules: [
      { toolPattern: '^process_manage$', argEquals: { op: ['list', 'logs'] }, exempt: true },
      { toolPattern: '^bash_exec$', looksOnly: 'command', exempt: true },
      { toolPattern: '^(?:bash|bash_exec|bash_persistent|pwsh|pwsh_persistent|process_manage)$' },
      // A project's own hooks run with a commit, and with a change of branch.
      { toolPattern: '^git_ops$', argEquals: { op: ['commit'] } },
      { toolPattern: '^git_ops$', argEquals: { op: ['branch'] }, argPresent: ['branch'] },
      // Any other tool that starts a shell, such as a `custom_*` shell template.
      { toolPattern: '', runsCommands: true },
    ],
    reason: 'She wants to run a command on the server.',
  },
  {
    id: 'files',
    label: 'Change files outside her workspace',
    defaultAction: 'ask',
    // Outside of it there is only the system of her own container.
    whenSeparate: 'hidden',
    rules: [{ toolPattern: '^fs_(?:write|edit)$', pathOutsideWorkspace: 'path' }],
    reason: 'She wants to change a file outside her workspace.',
  },
  {
    id: 'tools',
    label: 'Add tools and plugins',
    defaultAction: 'ask',
    rules: [
      { toolPattern: '^(?:forge_create_tool|mcp_connect_server)$' },
      { toolPattern: '^forge_toggle_tool$', argEquals: { enabled: [true] } },
    ],
    reason: 'She wants to add a tool or plugin that can act on its own.',
  },
  {
    id: 'messages',
    label: 'Send mail, messages and posts in your name',
    defaultAction: 'ask',
    isOutside: true,
    rules: [
      { toolPattern: '^(?:bash_exec|process_manage)$', sendsOut: 'command' },
      { toolPattern: '^channel_send$', argPresent: ['to'] },
      { toolPattern: '^channel_send$', argPresent: ['targetId'] },
    ],
    reason: 'She wants to send something to other people.',
  },
  {
    // Which step in her browser belongs here, the tool itself says: it knows what stands on the button.
    id: 'accounts',
    label: 'Sign in to websites, and open accounts there',
    defaultAction: 'ask',
    isOutside: true,
    rules: [],
    reason: 'She wants to sign in or open an account on a website.',
  },
  {
    // Not part of "Go ahead": that is about writing to people, and this is the owner's money.
    id: 'money',
    label: 'Buy, book and pay on websites',
    defaultAction: 'ask',
    rules: [],
    reason: 'She wants to do something that may cost money.',
  },
  {
    id: 'mailbox',
    label: 'Sort your mail and change your calendar',
    defaultAction: 'ask',
    rules: [{ toolPattern: '^mail_organize$', argEquals: { action: ['archive', 'trash', 'spam', 'move'] } }],
    reason: 'She wants to move mail in your mailbox.',
  },
  {
    id: 'sharing',
    label: 'Make a link that anybody can open',
    defaultAction: 'ask',
    isOutside: true,
    rules: [{ toolPattern: '^library_share$' }],
    reason: 'She wants to make a link that anybody can open.',
  },
  {
    id: 'devices',
    label: 'Control your other computers, and locks and alarms at home',
    defaultAction: 'ask',
    rules: [
      { toolPattern: '^(?:ssh_exec|mesh_dispatch|mesh_register_node|mesh_remove_node)$' },
      { toolPattern: '^mesh_iot_control$', argEquals: { mode: ['list_states', 'get_state'] }, exempt: true },
      { toolPattern: '^mesh_iot_control$', argEquals: { domain: LOW_RISK_HOME_DOMAINS }, exempt: true },
      { toolPattern: '^mesh_iot_control$' },
    ],
    reason: 'She wants to control another computer or a device in your home.',
  },
  {
    id: 'own-requests',
    label: 'Approve something she proposed herself',
    defaultAction: 'ask',
    isHidden: true,
    rules: [
      { toolPattern: '^(?:draft_decide|skill_decide_diff)$', argEquals: { decision: ['approve'] } },
    ],
    reason: 'She wants to approve something that she proposed.',
  },
]

/** Groups that were two in older versions. */
const OLD_GROUPS: Readonly<Record<string, readonly string[]>> = { devices: ['remote', 'home'] }
const isAction = (value: unknown): value is SentinelAction => value === 'allow' || value === 'ask' || value === 'deny'

/** What the owner chose for single groups. Anything unknown is left out, so its group keeps the careful default. */
export function readOwnChoices(saved: unknown): Record<string, SentinelAction> {
  const choices: Record<string, SentinelAction> = {}
  if (typeof saved !== 'object' || saved === null) return choices
  const all = saved as Record<string, unknown>
  for (const { id, isHidden } of DEFAULT_POLICY_GROUPS) {
    const old = (OLD_GROUPS[id] ?? []).map(name => all[name])
    // Of two old choices the stricter one counts for both.
    const action = all[id] ?? (old.some(isAction) ? old.includes('deny') ? 'deny' : old.every(item => item === 'allow') ? 'allow' : 'ask' : undefined)
    // A yes to her own proposals is the owner's, whatever an older version offered.
    if (isAction(action) && (isHidden !== true || action === 'deny')) choices[id] = action
  }
  return choices
}

/**
 * What counts for each group now. Supports either the 4-tier `autonomyPreset`
 * or legacy `outsideSteps` (`go`), overlaid with explicit per-group choices.
 */
export function readPolicy(settings: { get(name: string): unknown }, isSeparate: boolean = false): PolicyChoice[] {
  const own = readOwnChoices(settings.get('policy'))
  const presetId = typeof settings.get('autonomyPreset') === 'string' ? String(settings.get('autonomyPreset')) : ''
  const preset = resolveAutonomyPreset(presetId)
  const mayGo = settings.get('outsideSteps') === 'go'
  return DEFAULT_POLICY_GROUPS.map(({ id, label, defaultAction, isOutside, isHidden, whenSeparate }) => {
    const hers = isSeparate ? whenSeparate : undefined
    const isOpen = hers !== undefined || (isOutside === true && mayGo)
    const presetChoice = isHidden === true ? undefined
      // Without a container around them, commands reach everything that is the owner's.
      : preset?.id === 'approve-for-me' && id === 'commands' && !isSeparate ? 'ask' : preset?.policy[id]
    return {
      id,
      label: typeof hers === 'object' ? hers.label : label,
      choice: hers === 'hidden' ? 'allow' : own[id] ?? presetChoice ?? (isOpen ? 'allow' : defaultAction),
      isOutside: isOutside === true,
      isOwn: own[id] !== undefined,
      isHidden: isHidden === true || hers === 'hidden',
    }
  })
}

export const policyActions = (choices: readonly PolicyChoice[]): Record<string, SentinelAction> => Object.fromEntries(choices.map(({ id, choice }) => [id, choice]))

/**
 * Turn the groups into ordered rules.
 * @param overrides - the owner's own choice for a group id. Groups without one use their default.
 */
export function buildPolicyRules(
  overrides: Readonly<Record<string, SentinelAction>> = {},
  groups: readonly PolicyGroup[] = DEFAULT_POLICY_GROUPS,
): SentinelRule[] {
  // "Never" also covers the harmless steps that otherwise need no question.
  return groups.flatMap(group => group.rules.filter(rule => rule.exempt !== true || (overrides[group.id] ?? group.defaultAction) !== 'deny').map(({ exempt, ...matcher }) => ({
    ...matcher,
    action: exempt === true ? 'allow' as const : (overrides[group.id] ?? group.defaultAction),
    reason: group.reason,
    group: group.id,
  })))
}
