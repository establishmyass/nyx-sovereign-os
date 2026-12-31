/** Only live discovery can confirm the worker's cache. The job stores an older snapshot. */
export function patchReview(job, projects, enabled, now, zh) {
  if (job.status !== 'done' || !job.files.some(file => file.kind === 'patch')) return null
  const original = job.project
  const t = (en, cn) => zh ? cn : en
  const unavailable = reason => ({
    available: false,
    hint: t('Cannot request changes. ', '无法继续修改。') + reason,
  })
  const recovery = t(
    ' A new grant cannot restore the old cache. To keep the changes, download and review the patch, apply it and commit, then authorize that commit for a new task.',
    '重新授权无法恢复旧缓存。要保留改动，请下载并审阅补丁，应用并提交后授权新提交，开始新任务。')
  const lost = reason => unavailable(reason + recovery)
  const live = projects?.find(p => p.node === original.node)
  if (original.protocol !== 2 || (live && live.protocol !== 2)) return unavailable(t(
    'This older worker does not support patch feedback. Download the patch and use an updated worker for new tasks.',
    '旧版执行端不支持基于补丁继续修改。请下载补丁，更新执行端后开始新任务。'))
  if (original.until <= now || (live && live.grant === original.grant && live.until <= now)) return lost(t(
    'The original grant expired.', '原授权已过期。'))
  if (!enabled) return unavailable(t(
    'Check computer control, coding agents and device permissions in Settings, then refresh.',
    '请在设置中检查电脑操作、编程助手和设备权限，然后刷新。'))
  if (!projects) return { available: false, hint: t('Checking the original grant and patch cache…', '正在检查原授权和补丁缓存…') }
  if (!live) return unavailable(t(
    'The original grant could not be verified. Check that the original computer is online and the grant is still active, then refresh. Revocation or a worker restart clears the cache.',
    '暂时无法确认原授权。请检查原电脑是否在线、原授权是否仍有效，然后刷新。撤销授权或重启执行端会清空缓存。') + recovery)
  if (live.pairedAt !== original.pairedAt || live.grant !== original.grant || live.base !== original.base)
    return lost(t('The original pairing, grant or commit no longer matches this computer.', '配对、授权或提交已变更。'))
  if (!live.reviews?.includes(job.id)) return lost(t(
    'This patch is missing from the worker’s cache. It keeps only the last 4 completed patches in memory.',
    '执行端缓存中没有此补丁。内存中仅保留最近 4 份已完成的补丁。'))
  return {
    available: true,
    hint: t(
      'Request changes in chat while this patch is cached. The worker keeps the last 4 patches in memory until the grant expires, is revoked or the worker restarts.',
      '缓存有效时，直接在对话里说要怎么改。执行端仅保留最近 4 份补丁，授权到期、撤销或执行端重启后缓存失效。'),
  }
}
