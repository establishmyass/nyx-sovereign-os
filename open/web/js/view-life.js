// Mount lifetime for a view: a generation number plus an AbortController for its reads.
// Reads started for an earlier mount, tab or folder are aborted and their results ignored.
import { isAbortError, showToast } from './api.js';
import { t } from './i18n.js';

export class ViewLife {
  constructor() {
    this._gen = 0;
    this._ctrl = new AbortController();
  }

  get signal() {
    return this._ctrl.signal;
  }

  start() {
    this.stop();
    return this._gen;
  }

  stop() {
    this._gen += 1;
    this._ctrl.abort();
    this._ctrl = new AbortController();
  }

  get token() {
    return this._gen;
  }

  isCurrent(token) {
    return token === this._gen;
  }
}

// Runs a button action: one at a time, and a failure always reaches the owner.
export async function runAction(button, fn) {
  if (button && button.disabled) return false;
  if (button) button.disabled = true;
  try {
    await fn();
    return true;
  } catch (err) {
    if (!isAbortError(err)) showToast(err.message, true);
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

// Shown until the first answer arrives, so an unread list never looks like an empty one.
export function loadingState() {
  const box = document.createElement('div');
  box.className = 'empty-state';
  const p = document.createElement('p');
  p.textContent = t('status.loading');
  box.appendChild(p);
  return box;
}
