/**
 * What Nyx asks about before she acts, grouped the way an owner thinks about it.
 * `nyx up`, `nyx ask` and every other boot through `createNyxOs` use these rules.
 * @module @nyx-os/sentinel/default-policy
 */

import type { PolicyGroup, SentinelAction, SentinelRule } from './types.ts'

/** Home Assistant domains where a wrong call is harmless and easy to undo. A scene isn't one, because it can open a lock. */
const LOW_RISK_HOME_DOMAINS = ['light', 'fan', 'media_player', 'input_boolean', 'input_number', 'input_select']

export const DEFAULT_POLICY_GROUPS: readonly PolicyGroup[] = [
  {
    id: 'commands',
    label: 'Run commands on the server',
    defaultAction: 'ask',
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
    id: 'remote',
    label: 'Run commands on your other devices',
    defaultAction: 'ask',
    rules: [{ toolPattern: '^(?:ssh_exec|mesh_dispatch)$' }],
    reason: 'She wants to run a command on another device.',
  },
  {
    id: 'files',
    label: 'Change files outside her workspace',
    defaultAction: 'ask',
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
    label: 'Message other people',
    defaultAction: 'ask',
    rules: [
      { toolPattern: '^channel_send$', argPresent: ['to'] },
      { toolPattern: '^channel_send$', argPresent: ['targetId'] },
      { toolPattern: '^mesh_a2a_delegate$' },
    ],
    reason: 'She wants to send a message to someone other than you.',
  },
  {
    id: 'mailbox',
    label: 'Move your mail to another folder',
    defaultAction: 'ask',
    rules: [{ toolPattern: '^mail_organize$', argEquals: { action: ['archive', 'trash', 'spam', 'move'] } }],
    reason: 'She wants to move mail in your mailbox.',
  },
  {
    id: 'sharing',
    label: 'Make a link that anybody can open',
    defaultAction: 'ask',
    rules: [{ toolPattern: '^library_share$' }],
    reason: 'She wants to make a link that anybody can open.',
  },
  {
    id: 'home',
    label: 'Control locks, alarms and other home devices',
    defaultAction: 'ask',
    rules: [
      { toolPattern: '^mesh_iot_control$', argEquals: { mode: ['list_states', 'get_state'] }, exempt: true },
      { toolPattern: '^mesh_iot_control$', argEquals: { domain: LOW_RISK_HOME_DOMAINS }, exempt: true },
      { toolPattern: '^mesh_iot_control$' },
    ],
    reason: 'She wants to control a device in your home.',
  },
  {
    id: 'own-requests',
    label: 'Approve something she proposed herself',
    defaultAction: 'ask',
    rules: [
      { toolPattern: '^(?:draft_decide|skill_decide_diff)$', argEquals: { decision: ['approve'] } },
      { toolPattern: '^skydive_confirm_action$', argEquals: { decision: ['confirm'] } },
    ],
    reason: 'She wants to approve something that she proposed.',
  },
]

/** Read the owner's saved choices. Anything unknown is left out, so its group keeps the careful default. */
export function readPolicyChoices(saved: unknown): Record<string, SentinelAction> {
  const choices: Record<string, SentinelAction> = {}
  if (typeof saved !== 'object' || saved === null) return choices
  for (const [id, action] of Object.entries(saved)) {
    const isKnown = DEFAULT_POLICY_GROUPS.some(group => group.id === id)
    if (isKnown && (action === 'allow' || action === 'ask' || action === 'deny')) choices[id] = action
  }
  return choices
}

/**
 * Turn the groups into ordered rules.
 * @param overrides - the owner's own choice for a group id. Groups without one use their default.
 */
export function buildPolicyRules(
  overrides: Readonly<Record<string, SentinelAction>> = {},
  groups: readonly PolicyGroup[] = DEFAULT_POLICY_GROUPS,
): SentinelRule[] {
  // "Never" also covers the harmless steps that otherwise need no question.
  return groups.flatMap(group => group.rules.filter(rule => rule.exempt !== true || overrides[group.id] !== 'deny').map(({ exempt, ...matcher }) => ({
    ...matcher,
    action: exempt === true ? 'allow' as const : (overrides[group.id] ?? group.defaultAction),
    reason: group.reason,
  })))
}
