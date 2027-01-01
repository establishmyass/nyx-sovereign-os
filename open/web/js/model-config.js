// One writer for /api/v1/models/config, shared by the composer pills and Settings.
import { apiFetch } from './api.js';
import { clientStore } from './client-store.js';

// Routes that move with the executor. A planner or lab route the owner set to something else stays.
export function routesForSwitch(config, route) {
  const old = (config && config.routes) || {};
  const exec = old.executor || '';
  const routes = { executor: route };
  const kept = [];
  for (const role of ['planner', 'cairn_worker']) {
    const custom = Boolean(old[role] && old[role] !== exec && old[role] !== route);
    if (custom) kept.push(role);
    else routes[role] = route;
  }
  return { routes, kept };
}

// Sends only the changed fields and makes the server's answer the cached truth.
export async function saveModelConfig(patch) {
  const res = await apiFetch('/api/v1/models/config', { method: 'POST', body: patch });
  const cur = clientStore.get('models') || {};
  const next = { ...cur, config: res.config || cur.config || {} };
  for (const field of ['resolvedRoute', 'ledger', 'providers', 'plans']) {
    if (res[field] !== undefined && res[field] !== null) next[field] = res[field];
  }
  if (Array.isArray(res.plans)) clientStore.commit('plans', { plans: res.plans });
  clientStore.commit('models', next);
  // An older server leaves out the resolved route.
  if (res.resolvedRoute === undefined) {
    await clientStore.swr('models', (signal) => apiFetch('/api/v1/models', { signal }), { force: true });
  }
  return clientStore.get('models');
}
