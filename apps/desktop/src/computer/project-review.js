/**
 * Independent review gets a clean working tree, the goal and fixed check names.
 * Never forward verifier logs or give the model control of retries or publication.
 */
export async function develop({mode, signal, report, edit, verify, remember}) {
  const check = () => signal.throwIfAborted()
  check()
  const draft = await edit()
  check()
  remember(draft.patch)
  const first = await verify(draft)
  check()
  if (mode !== 'auto') return {candidate:draft, result:first}

  const failed = Object.keys(first.checks).filter(k => first.checks[k].after === 'failed')
  const summary = {draft:first.after ? 'passed' : 'failed',failed}
  report({state:'reviewing',review:{...summary,outcome:'running'}})
  check()
  const second = await edit(draft, failed)
  check()
  if (draft.patch.equals(second.patch)) {
    report({review:{...summary,outcome:'unchanged'},note:second.note})
    return {candidate:draft,result:first}
  }
  // Do not let the second pass remove a failed test surface to get a green result.
  if (draft.plan.files.some(path => !second.plan.files.includes(path))) {
    throw Error('Review dropped a checked file. Start a new task for a different scope.')
  }
  remember(second.patch)
  report({review:{...summary,outcome:'revised'}})
  const result = await verify(second,first)
  check()
  return {candidate:second,result}
}

export function direction(prompt, prior) {
  if (!prior) return prompt
  const origin = prior.goal ? 'Original goal for context only (earlier instructions may be superseded):\n'+prior.goal+'\n' : ''
  return origin + 'Continue the changes in the working copy. The latest direction below has priority.\n'+prompt
}
