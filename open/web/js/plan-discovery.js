// Tells the owner whether a model list is live, an older saved copy, or could not be read.
import { showToast } from './api.js';
import { t } from './i18n.js';

export function reportDiscovery(plans, okText = '') {
  const list = (Array.isArray(plans) ? plans : [plans]).filter((p) => p && p.discovery && p.discovery.source);
  const named = (source) => list
    .filter((p) => p.discovery.source === source && (p.signedIn !== false || source === 'failed'))
    .map((p) => `${p.label || p.id}${p.discovery.error ? ` (${p.discovery.error})` : ''}`);
  const failed = named('failed');
  const cached = named('cached');
  if (failed.length > 0) {
    showToast(`${t('set.discoveryFailed')}: ${failed.join(', ')}`, true);
  } else if (cached.length > 0) {
    showToast(`${t('set.discoveryCached')}: ${cached.join(', ')}`, true);
  } else {
    showToast(okText || t('set.syncModelsOk'));
  }
}
