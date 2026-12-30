/**
 * What Nyx asks about before she acts, grouped the way an owner thinks about it.
 * `nyx up`, `nyx ask` and every other boot through `createNyxOs` use these rules.
 * @module @nyx-os/sentinel/default-policy
 */

import type { PolicyChoice, PolicyGroup, SentinelAction, SentinelRule } from './types.ts'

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
    summary: 'Review every change and outgoing message before it happens.',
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
    summary: 'Allow workspace tasks and mail sorting. Other changes need approval.',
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
    summary: 'Also allow outgoing messages, file changes and new plugins. Sign-ins, purchases and computer control need approval.',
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
    summary: 'Allow account actions and routine device controls. Approve each computer session and payment.',
    warning: 'Nyx may send messages and sign in automatically. You still choose the apps and duration for each computer session and confirm each payment.',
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
    needsWalls: true,
    whenSeparate: { label: 'Run programs and change files in the workspace' },
    rules: [
      { toolPattern: '^process_manage$', argEquals: { op: ['list', 'logs'] }, exempt: true },
      { toolPattern: '^bash_exec$', looksOnly: 'command', exempt: true },
      { toolPattern: '^(?:bash|bash_exec|bash_persistent|pwsh|pwsh_persistent|process_manage)$' },
      // A project's own hooks run with a commit, and with a change of branch.
      { toolPattern: '^git_ops$', argEquals: { op: ['commit'] } },
      { toolPattern: '^git_ops$', argEquals: { op: ['branch'] }, argPresent: ['branch'] },
      { toolPattern: '^fs_(?:write|edit)$', gitMetadata: 'path' },
      // Any other tool that starts a shell.
      { toolPattern: '', runsCommands: true },
    ],
    reason: 'Nyx wants to run a command on the server.',
  },
  {
    id: 'files',
    label: 'Read and change files outside the workspace',
    defaultAction: 'ask',
    needsWalls: true,
    // Outside of it there is only the system of her own container.
    whenSeparate: 'hidden',
    rules: [
      { toolPattern: '^fs_(?:write|edit)$', pathOutsideWorkspace: 'path' },
      { toolPattern: '^fs_(?:read|list|search)$', readsOutside: 'path' },
      { toolPattern: '^data_query$', readsOutside: 'filePath' },
      { toolPattern: '^git_ops$', readsOutside: 'cwd' },
    ],
    reason: 'Nyx wants to look at or change something outside the workspace.',
  },
  {
    id: 'tools',
    label: 'Add plugins',
    defaultAction: 'ask',
    rules: [
      { toolPattern: '^mcp_connect_server$' },
    ],
    reason: 'Nyx wants to add a plugin that can act on its own.',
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
    reason: 'Nyx wants to send something to other people.',
  },
  {
    // Which step in her browser belongs here, the tool itself says: it knows what stands on the button.
    id: 'accounts',
    label: 'Sign in to websites, and open accounts there',
    defaultAction: 'ask',
    isOutside: true,
    rules: [],
    reason: 'Nyx wants to sign in or open an account on a website.',
  },
  {
    // Not part of "Go ahead": that is about writing to people, and this is the owner's money.
    id: 'money',
    label: 'Buy, book and pay on websites',
    defaultAction: 'ask',
    rules: [],
    reason: 'Nyx wants to do something that may cost money.',
  },
  {
    id: 'mailbox',
    label: 'Sort your mail and change your calendar',
    defaultAction: 'ask',
    rules: [{ toolPattern: '^mail_organize$', argEquals: { action: ['archive', 'trash', 'spam', 'move'] } }],
    reason: 'Nyx wants to move mail in your mailbox.',
  },
  {
    id: 'sharing',
    label: 'Make a link that anybody can open',
    defaultAction: 'ask',
    isOutside: true,
    rules: [{ toolPattern: '^library_share$' }],
    reason: 'Nyx wants to make a link that anybody can open.',
  },
  {
    id: 'devices',
    label: 'Control your other computers and devices',
    defaultAction: 'ask',
    rules: [
      { toolPattern: '^(?:ssh_exec|mesh_dispatch|mesh_register_node|mesh_remove_node)$' },
    ],
    reason: 'Nyx wants to control another computer or device of yours.',
  },
  {
    id: 'own-requests',
    label: 'Approve a proposal made by Nyx',
    defaultAction: 'ask',
    isHidden: true,
    rules: [
      { toolPattern: '^(?:draft_decide|skill_decide_diff)$', argEquals: { decision: ['approve'] } },
    ],
    reason: 'Nyx wants to approve something that Nyx proposed.',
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
  return DEFAULT_POLICY_GROUPS.map(({ id, label, defaultAction, isOutside, isHidden, whenSeparate, needsWalls }) => {
    const hers = isSeparate ? whenSeparate : undefined
    const isOpen = hers !== undefined || (isOutside === true && mayGo)
    const presetChoice = isHidden === true ? undefined : preset?.policy[id]
    const mayAlways = id !== 'money' && isHidden !== true && (isSeparate || needsWalls !== true)
    const wanted = own[id] ?? presetChoice ?? (isOpen ? 'allow' : defaultAction)
    return {
      id,
      // Without a selection, ordinary edits retain the historical workspace
      // default. Asking about host commands alone must not add a prompt to every edit.
      ...(id === 'commands' ? { workspaceEdits: own[id] ?? presetChoice ?? 'allow' } : {}),
      label: typeof hers === 'object' ? hers.label : label,
      choice: hers === 'hidden' ? 'allow' : wanted === 'allow' && !mayAlways ? 'ask' : wanted,
      isOutside: isOutside === true,
      isOwn: own[id] !== undefined,
      isHidden: isHidden === true || hers === 'hidden',
      mayAlways,
    }
  })
}

export function policyActions(choices: readonly PolicyChoice[]): Record<string, SentinelAction> {
  const actions = Object.fromEntries(choices.map(({ id, choice }) => [id, choice]))
  const edits = choices.find(group => group.id === 'commands')?.workspaceEdits
  if (edits) actions.workspaceEdits = edits
  return actions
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
  const rules: SentinelRule[] = groups.flatMap(group => group.rules.filter(rule => rule.exempt !== true || (overrides[group.id] ?? group.defaultAction) !== 'deny').map(({ exempt, ...matcher }) => ({
    ...matcher,
    action: exempt === true ? 'allow' as const : (overrides[group.id] ?? group.defaultAction),
    reason: group.reason,
    group: group.id,
  })))
  const action = overrides.workspaceEdits ?? overrides.commands
  if (action && action !== 'allow' && groups.some(group => group.id === 'commands')) {
    rules.push({ group: 'commands', toolPattern: '^fs_(?:write|edit)$', pathInsideWorkspace: 'path',
      action, reason: 'Nyx wants to change a file in the workspace.' })
  }
  return rules
}
