import { describe, expect, it } from 'vitest'
import { buildPolicyRules } from '../src/default-policy.ts'
import { isLookOnlyCommand } from '../src/look-only.ts'

describe('commands that only look', () => {
  it('knows them', () => {
    for (const command of [
      'df -h',
      'df -h / ; du -xh --max-depth=2 / 2>/dev/null | sort -rh | head -15',
      'uptime && free -m',
      'ls -la ~/projects',
      'ls /etc|wc -l',
      'uname -a;',
      'du -d 1 . | sort -nr | head -n 5',
      'ls -la | tail -n10 | wc -c',
    ]) expect(isLookOnlyCommand(command), command).toBe(true)
  })

  it('asks about everything else', () => {
    for (const command of [
      '', 'rm -rf x', 'df; rm x', 'df & rm x', 'df\nrm x', 'df $(rm x)', 'df `rm x`', 'ls > x', 'ls >> x', 'ls 2> x', 'ls 2>/dev/nullx',
      'ls 2>/dev/null>x', 'du | sort -o x', 'du | sort --output=x', 'du | sort x', 'sort x', 'head /etc/shadow', 'ls | xargs rm', 'cat x',
      'df | sh', 'ls "$(rm x)"', 'ls \'x\'', 'X=1 ls', './ls', '/tmp/ls', 'ls *', 'ls {a,b}', 'df |& sh', 'df ||', '|df', 'env', 'ps aux', 'date -s 1',
      'du --files0-from=names', 'du -Xexceptions', 'du -L .', 'ls --unknown', 'ls -L', 'ls | head 3',
      'ls | head -n 5 6', 'du | wc 4', 'du | tail 1', 'du | sort 2', 'ls | sort -k 2 3',
      `ls ${'a'.repeat(600)}`,
    ]) expect(isLookOnlyCommand(command), command).toBe(false)
  })

  it('stays silent only while the owner didn\'t choose "never"', () => {
    expect(buildPolicyRules().some(rule => rule.looksOnly !== undefined && rule.action === 'allow')).toBe(true)
    expect(buildPolicyRules({ commands: 'deny' }).some(rule => rule.looksOnly !== undefined)).toBe(false)
  })
})
