/**
 * Asks for approvals in the terminal while `nyx ask` runs.
 * @module @nyx-os/cli/terminal-approvals
 */

import type { NyxKernel } from '@nyx-os/kernel'
import type { NyxSentinelService, PendingImApproval } from '@nyx-os/sentinel'
import { createInterface } from 'node:readline/promises'

/** Make control characters visible, so that a command can't redraw the question it is shown in. */
export function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, char => char === '\n' || char === '\t'
    ? char
    : `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`)
}

export function answerApprovalsInTerminal(
  os: { readonly kernel: NyxKernel, readonly sentinel: NyxSentinelService },
  options: {
    readonly approveAll?: boolean
    readonly input?: NodeJS.ReadableStream
    readonly output?: NodeJS.WritableStream
  } = {},
): void {
  const output = options.output ?? process.stderr
  // One question at a time, even when helpers ask together.
  let queue = Promise.resolve()
  os.kernel.on<PendingImApproval>('sentinel:approval-requested', (approval) => {
    queue = queue.then(async () => {
      output.write(`\n${printable(approval.reason)}\n${printable(approval.toolName)}: ${printable(approval.detail)}\n`)
      if (options.approveAll === true) {
        output.write('Approved by --yes.\n')
        os.sentinel.decidePending(approval.code, 'approve', 'terminal --yes')
        return
      }
      const terminal = createInterface({ input: options.input ?? process.stdin, output })
      try {
        const answer = await terminal.question('Go ahead? [y/N] ')
        os.sentinel.decidePending(approval.code, /^y(?:es)?$/i.test(answer.trim()) ? 'approve' : 'deny', 'terminal')
      } finally {
        terminal.close()
      }
    }).catch(() => { os.sentinel.decidePending(approval.code, 'deny', 'terminal') })
  })
}
