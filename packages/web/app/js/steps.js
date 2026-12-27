/** Some of her tools stand in front of several steps. This says which step a call means, as `stepOf` in the server does. */

/**
 * @param {string} name @param {any} args
 * @returns {[name: string, about?: string]} the step, and the words that say the most about it, where it isn't the tool itself
 */
export function stepBehind(name, args) {
  const { path, find, list, query, where, about, kind, content, replaces, from, relation, to, isKeptPromise, number } = args ?? {}
  const isRelation = from !== undefined && relation !== undefined && to !== undefined
  const pair = `${from ?? ''} ${relation ?? ''} ${to ?? ''}`
  if (name === 'fs_read') return find ? ['fs_search', find] : list === true || !path ? ['fs_list', path ?? ''] : [name]
  if (name === 'memory_recall') return where === 'chats' || number ? ['session_recall', number ? `#${number}` : query] : where === 'promises' ? ['memory_commitment_list'] : where === 'pinned' ? ['memory_profile'] : about ? ['memory_entity_graph', about] : [name]
  if (name === 'memory_remember') return kind === 'promise' ? ['memory_commitment_add', content] : kind === 'relation' || isRelation ? ['memory_entity_link', pair] : replaces ? ['memory_supersede', content] : [name]
  if (name === 'teammate_manage') return args?.op === 'create' ? ['teammate_make', args.name] : args?.op === 'list' ? ['teammate_look'] : [name, args?.name]
  if (name === 'memory_forget') return isKeptPromise === true ? ['memory_commitment_done'] : isRelation ? ['memory_entity_invalidate', pair] : [name]
  return [name]
}
