// Unified native client shell bridge for Linux Desktop (.AppImage) and Android (.apk)

export function getShellInfo() {
  if (typeof window === 'undefined') return null;
  if (window.nyxAndroid) {
    return {
      kind: 'android',
      label: 'Android APK Shell',
      version: window.nyxAndroid.version || '6.0.0'
    };
  }
  if (window.nyxDesktop) {
    return {
      kind: 'desktop',
      label: 'Linux AppImage Shell',
      version: window.nyxDesktop.version || '6.0.0'
    };
  }
  return null;
}

export function openNativeShellSettings() {
  if (typeof window === 'undefined') return;
  if (window.nyxAndroid && typeof window.nyxAndroid.openSettings === 'function') {
    window.nyxAndroid.openSettings();
  } else if (window.nyxDesktop && typeof window.nyxDesktop.switchServer === 'function') {
    window.nyxDesktop.switchServer();
  }
}

export function notifyNativeShell(title, body) {
  if (typeof window === 'undefined') return;
  try {
    if (window.nyxDesktop && typeof window.nyxDesktop.notify === 'function') {
      window.nyxDesktop.notify({ title, body });
      return;
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
      new Notification(title, { body });
    }
  } catch {
    // ignore notification restrictions
  }
}

export function consumeIncomingDraft() {
  try {
    const params = new URLSearchParams(window.location.search);
    const draft = params.get('draft') || '';
    if (draft && window.history && window.history.replaceState) {
      params.delete('draft');
      const qs = params.toString();
      window.history.replaceState({}, '', qs ? `/?${qs}` : '/');
    }
    return draft;
  } catch {
    return '';
  }
}
